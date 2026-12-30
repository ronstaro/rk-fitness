import { supabase } from "../lib/supabase.js";
import { wasRejectedByServer } from "../lib/requestOutcome.js";

const WORKOUT_VIDEO_BUCKET = "workout-videos";
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const VIDEO_EXTENSIONS = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
};

const VIDEO_TYPES_BY_EXTENSION = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  m4v: "video/x-m4v",
};

function videoContentType(file) {
  if (!file) return null;
  if (Object.hasOwn(VIDEO_EXTENSIONS, file.type)) return file.type;
  if (file.type) return null;
  const extension = file.name?.split(".").pop()?.toLowerCase();
  return VIDEO_TYPES_BY_EXTENSION[extension] ?? null;
}

function nullableNumber(value) {
  if (value === "" || value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

// The API returns at most 1,000 rows per request and silently drops the rest,
// and a long id list can exceed the URL limit. Details are therefore loaded in
// small id batches, and each batch page by page.
const DETAIL_ID_BATCH = 50;
const DETAIL_PAGE_SIZE = 500;
const SIGNED_URL_BATCH = 100;

function inBatches(items, size) {
  const batches = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}

async function fetchRowsByIds(table, columns, idColumn, ids, orderColumn) {
  const batches = await Promise.all(
    inBatches(ids, DETAIL_ID_BATCH).map(async (batch) => {
      const rows = [];
      for (;;) {
        const { data, error } = await supabase
          .from(table)
          .select(columns)
          .in(idColumn, batch)
          .order(orderColumn, { ascending: true })
          .order("id", { ascending: true })
          .range(rows.length, rows.length + DETAIL_PAGE_SIZE - 1);

        if (error) throw error;
        rows.push(...(data ?? []));
        if ((data?.length ?? 0) < DETAIL_PAGE_SIZE) return rows;
      }
    })
  );
  return batches.flat();
}

// One request signs many videos. A missing file only leaves its own exercise
// without a player.
async function signWorkoutVideos(paths) {
  const urls = new Map();
  await Promise.all(
    inBatches(paths, SIGNED_URL_BATCH).map(async (batch) => {
      const { data } = await supabase.storage
        .from(WORKOUT_VIDEO_BUCKET)
        .createSignedUrls(batch, 60 * 60);

      for (const item of data ?? []) {
        if (item.path && item.signedUrl && !item.error) urls.set(item.path, item.signedUrl);
      }
    })
  );
  return urls;
}

function groupBy(rows, column) {
  const groups = new Map();
  for (const row of rows) {
    const group = groups.get(row[column]);
    if (group) group.push(row);
    else groups.set(row[column], [row]);
  }
  return groups;
}

async function attachWorkoutDetails(workouts) {
  if (workouts.length === 0) return [];

  const exercises = await fetchRowsByIds(
    "workout_log_exercises",
    "id, workout_log_id, exercise_order, exercise_name, prescribed_sets, prescribed_reps, target_weight_kg, target_rir, exercise_type, target_speed_kmh, rest_seconds, trainer_notes, trainee_notes, is_completed, video_path, video_uploaded_at, trainer_feedback, exercise_group_id",
    "workout_log_id",
    workouts.map((workout) => workout.id),
    "exercise_order"
  );

  const [sets, videoUrls] = await Promise.all([
    fetchRowsByIds(
      "workout_log_sets",
      "id, workout_log_exercise_id, set_order, weight_kg, completed_reps, rir, previous_weight_kg, previous_reps, previous_rir, speed_kmh, previous_speed_kmh, is_completed",
      "workout_log_exercise_id",
      exercises.map((exercise) => exercise.id),
      "set_order"
    ),
    signWorkoutVideos(exercises.map((exercise) => exercise.video_path).filter(Boolean)),
  ]);

  const exercisesByWorkout = groupBy(exercises, "workout_log_id");
  const setsByExercise = groupBy(sets, "workout_log_exercise_id");

  return workouts.map((workout) => ({
    ...workout,
    exercises: (exercisesByWorkout.get(workout.id) ?? []).map((exercise) => ({
      ...exercise,
      video_url: videoUrls.get(exercise.video_path) ?? null,
      sets: setsByExercise.get(exercise.id) ?? [],
    })),
  }));
}

export async function fetchOpenWorkout(traineeId) {
  const { data: workout, error: workoutError } = await supabase
    .from("workout_logs")
    .select("id, trainee_id, program_name, program_goal, day_name, day_order, status, started_at")
    .eq("trainee_id", traineeId)
    .eq("status", "in_progress")
    .maybeSingle();

  if (workoutError) throw workoutError;
  if (!workout) return null;

  const { data: exercises, error: exercisesError } = await supabase
    .from("workout_log_exercises")
    .select("id, workout_log_id, exercise_order, exercise_name, prescribed_sets, prescribed_reps, target_weight_kg, target_rir, exercise_type, target_speed_kmh, rest_seconds, trainer_notes, trainee_notes, is_completed, video_path, video_uploaded_at, source_program_exercise_id, exercise_group_id")
    .eq("workout_log_id", workout.id)
    .order("exercise_order", { ascending: true });

  if (exercisesError) throw exercisesError;

  // The trainer's demo video (YouTube link, or an older uploaded file) stays
  // on the program exercise; a missing one only hides the button.
  const sourceIds = [
    ...new Set((exercises ?? []).map((exercise) => exercise.source_program_exercise_id).filter(Boolean)),
  ];
  const demoVideos = new Map();
  if (sourceIds.length > 0) {
    const { data: programExercises, error: demoError } = await supabase
      .from("program_exercises")
      .select("id, demo_video_path, demo_video_url")
      .in("id", sourceIds)
      .or("demo_video_path.not.is.null,demo_video_url.not.is.null");

    if (demoError) {
      console.error("Demo videos load error:", demoError);
    } else {
      for (const row of programExercises ?? []) {
        demoVideos.set(row.id, row);
      }
    }
  }

  const exerciseIds = (exercises ?? []).map((exercise) => exercise.id);
  let sets = [];

  if (exerciseIds.length > 0) {
    const { data: setRows, error: setsError } = await supabase
      .from("workout_log_sets")
      .select("id, workout_log_exercise_id, set_order, weight_kg, completed_reps, rir, previous_weight_kg, previous_reps, previous_rir, speed_kmh, previous_speed_kmh, is_completed")
      .in("workout_log_exercise_id", exerciseIds)
      .order("set_order", { ascending: true });

    if (setsError) throw setsError;
    sets = setRows ?? [];
  }

  const exercisesWithVideos = await Promise.all(
    (exercises ?? []).map(async (exercise) => {
      if (!exercise.video_path) return { ...exercise, video_url: null };

      const { data } = await supabase.storage
        .from(WORKOUT_VIDEO_BUCKET)
        .createSignedUrl(exercise.video_path, 60 * 60);

      return { ...exercise, video_url: data?.signedUrl ?? null };
    })
  );

  return {
    ...workout,
    exercises: exercisesWithVideos.map((exercise) => ({
      ...exercise,
      demo_video_path: demoVideos.get(exercise.source_program_exercise_id)?.demo_video_path ?? null,
      demo_video_url: demoVideos.get(exercise.source_program_exercise_id)?.demo_video_url ?? null,
      sets: sets.filter((set) => set.workout_log_exercise_id === exercise.id),
    })),
  };
}

export async function fetchCompletedWorkouts({ traineeId, limit = 50 } = {}) {
  let query = supabase
    .from("workout_logs")
    .select("id, trainee_id, source_program_id, program_name, program_goal, day_name, day_order, status, started_at, completed_at, trainer_feedback, trainer_reviewed_at")
    .eq("status", "completed")
    .order("completed_at", { ascending: false })
    .limit(limit);

  if (traineeId) {
    query = query.eq("trainee_id", traineeId);
  }

  const { data: workouts, error } = await query;
  if (error) throw error;

  return attachWorkoutDetails(workouts ?? []);
}

// Earlier completed workouts of one exercise, for the trainee's history
// sheet. Loaded only when needed. The name filter on the server is broad on
// purpose (contains, case-insensitive); the exact match is done by
// buildExerciseHistory so that "Hip Thrust" never picks up "Hip Thrust
// Single Leg". RLS limits the rows to the signed-in trainee's own workouts.
export const EXERCISE_HISTORY_LIMIT = 400;

export async function fetchExerciseHistory({ traineeId, exerciseName }) {
  const name = String(exerciseName ?? "").trim();
  if (!traineeId || !name) return { rows: [], truncated: false };
  // LIKE wildcards in a name become "any single character", so they can only
  // widen the server filter, never narrow it.
  const pattern = `%${name.replace(/[\\%_*]/g, "_")}%`;
  const { data, error } = await supabase
    .from("workout_log_exercises")
    .select("id, exercise_name, trainer_feedback, workout_logs!inner(id, trainee_id, status, completed_at, program_name, day_name), workout_log_sets(set_order, weight_kg, completed_reps, rir, is_completed)")
    .eq("workout_logs.trainee_id", traineeId)
    .eq("workout_logs.status", "completed")
    .ilike("exercise_name", pattern)
    .limit(EXERCISE_HISTORY_LIMIT);

  if (error) throw error;
  const rows = data ?? [];
  return { rows, truncated: rows.length >= EXERCISE_HISTORY_LIMIT };
}

export async function startWorkout(programDayId) {
  const { data, error } = await supabase.rpc("start_my_workout", {
    p_program_day_id: programDayId,
  });

  if (error) throw error;
  return data;
}

export async function updateWorkoutSet(setId, changes) {
  const payload = {};

  if (Object.hasOwn(changes, "weight_kg")) {
    payload.weight_kg = nullableNumber(changes.weight_kg);
  }
  if (Object.hasOwn(changes, "completed_reps")) {
    payload.completed_reps = nullableNumber(changes.completed_reps);
  }
  if (Object.hasOwn(changes, "rir")) {
    payload.rir = nullableNumber(changes.rir);
  }
  if (Object.hasOwn(changes, "speed_kmh")) {
    payload.speed_kmh = nullableNumber(changes.speed_kmh);
  }
  if (Object.hasOwn(changes, "is_completed")) {
    payload.is_completed = Boolean(changes.is_completed);
  }

  const { data, error } = await supabase
    .from("workout_log_sets")
    .update(payload)
    .eq("id", setId)
    .select("id, weight_kg, completed_reps, rir, previous_weight_kg, previous_reps, previous_rir, speed_kmh, previous_speed_kmh, is_completed")
    .single();

  if (error) throw error;
  return data;
}

export async function uploadExerciseVideo({
  traineeId,
  workoutId,
  exerciseId,
  file,
  previousPath,
}) {
  // Some Android gallery pickers hand over a file with an empty type, so
  // fall back to the file extension before rejecting it.
  const contentType = videoContentType(file);
  if (!contentType) {
    throw new Error("unsupported-video");
  }
  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error("video-too-large");
  }

  const extension = VIDEO_EXTENSIONS[contentType];
  const uniqueId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const path = `${traineeId}/${exerciseId}/${workoutId}-${uniqueId}.${extension}`;
  const { error: uploadError } = await supabase.storage
    .from(WORKOUT_VIDEO_BUCKET)
    .upload(path, file, {
      cacheControl: "3600",
      contentType,
      upsert: false,
    });

  if (uploadError) throw uploadError;

  let { data: savedExercise, error: updateError, status } = await supabase
    .from("workout_log_exercises")
    .update({ video_path: path, video_uploaded_at: new Date().toISOString() })
    .eq("id", exerciseId)
    .eq("workout_log_id", workoutId)
    .select("id, video_path, video_uploaded_at")
    .single();

  if (updateError) {
    if (wasRejectedByServer(status)) {
      await supabase.storage.from(WORKOUT_VIDEO_BUCKET).remove([path]);
      throw updateError;
    }

    // The reply was lost, so the video may already be saved. Check, and keep
    // the file when it is still unclear.
    const { data: currentExercise } = await supabase
      .from("workout_log_exercises")
      .select("id, video_path, video_uploaded_at")
      .eq("id", exerciseId)
      .maybeSingle();
    if (currentExercise?.video_path !== path) throw updateError;
    savedExercise = currentExercise;
  }

  if (previousPath && previousPath !== path) {
    await supabase.storage.from(WORKOUT_VIDEO_BUCKET).remove([previousPath]);
  }

  const { data: signedUrlData } = await supabase.storage
    .from(WORKOUT_VIDEO_BUCKET)
    .createSignedUrl(path, 60 * 60);

  return {
    ...savedExercise,
    video_url: signedUrlData?.signedUrl ?? null,
  };
}

export async function updateWorkoutExercise(exerciseId, changes) {
  const payload = {};

  if (Object.hasOwn(changes, "trainee_notes")) {
    payload.trainee_notes = changes.trainee_notes?.trim() || null;
  }
  if (Object.hasOwn(changes, "is_completed")) {
    payload.is_completed = Boolean(changes.is_completed);
  }

  const { data, error } = await supabase
    .from("workout_log_exercises")
    .update(payload)
    .eq("id", exerciseId)
    .select("id, trainee_notes, is_completed")
    .single();

  if (error) throw error;
  return data;
}

export async function finishWorkout(workoutId) {
  const { error } = await supabase.rpc("finish_my_workout", {
    p_workout_id: workoutId,
  });

  if (error) throw error;
}

// Saves the whole review at once. The server sets the reviewer and time, and
// an empty text clears that feedback.
export async function saveWorkoutReview(workoutId, generalFeedback, exerciseFeedback) {
  const { data, error } = await supabase.rpc("save_workout_review", {
    p_workout_id: workoutId,
    p_general_feedback: generalFeedback ?? "",
    p_exercise_feedback: exerciseFeedback.map(({ id, feedback }) => ({ id, feedback: feedback ?? "" })),
  });

  if (error) throw error;
  return data;
}

// Admin only. The database delete is the real action; removing the workout's
// video files afterwards is best-effort cleanup. A cleanup failure never
// turns a successful delete into a failure, it is only reported back.
export async function deleteWorkoutLog(workoutId) {
  const { data, error } = await supabase.rpc("delete_workout_log", {
    p_workout_id: workoutId,
  });

  if (error) throw error;

  const videoPaths = Array.isArray(data?.video_paths) ? data.video_paths : [];
  if (videoPaths.length === 0) return { videoCleanupFailed: false };

  try {
    const { data: removed, error: removeError } = await supabase.storage
      .from(WORKOUT_VIDEO_BUCKET)
      .remove(videoPaths);
    if (removeError) throw removeError;
    // remove() reports success even when RLS hides a file, so compare counts.
    if ((removed?.length ?? 0) < videoPaths.length) throw new Error("partial-video-cleanup");
    return { videoCleanupFailed: false };
  } catch (cleanupError) {
    console.warn("Workout video cleanup failed:", cleanupError?.name ?? cleanupError?.message);
    return { videoCleanupFailed: true };
  }
}
