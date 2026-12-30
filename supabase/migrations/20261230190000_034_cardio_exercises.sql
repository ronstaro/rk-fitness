-- 034: Cardio exercises.
--
-- An exercise is either strength (weight, reps, RIR: the default, and what
-- every existing row gets) or cardio. A cardio exercise is run in rounds: its
-- `sets` are the rounds, each logged set row is one round, and the only value
-- the trainee types is the speed in km/h.
--
-- The speed has its own columns instead of reusing weight_kg, so nothing that
-- reads weights (personal records, history, review comparison) can take
-- 12 km/h for 12 kg. A cardio row keeps weight, reps and RIR empty; `reps` of
-- the program exercise is NOT NULL and holds '1' (one pass per round).
--
-- workout_log_exercises gets the same columns so a started workout keeps the
-- type it started with (016 snapshot design). Changes to
-- private.start_current_trainee_workout, on top of the 029 body: copy the
-- type and target speed, pre-fill the speed like the weight, and look for
-- "last time" only among exercises of the same type.
--
-- No policy changes. Trainees get UPDATE on workout_log_sets.speed_kmh only,
-- under the existing "own open workout" policy, exactly like weight_kg.

begin;

alter table public.program_exercises
  add column exercise_type text not null default 'strength',
  add column target_speed_kmh numeric(5,2),
  add constraint program_exercises_type_check
    check (exercise_type in ('strength', 'cardio')),
  add constraint program_exercises_target_speed_check
    check (target_speed_kmh is null or (target_speed_kmh >= 0 and target_speed_kmh <= 100)),
  add constraint program_exercises_type_targets_check
    check (
      (exercise_type = 'strength' and target_speed_kmh is null)
      or (exercise_type = 'cardio' and target_weight_kg is null and target_rir is null)
    );

alter table public.workout_log_exercises
  add column exercise_type text not null default 'strength',
  add column target_speed_kmh numeric(5,2),
  add constraint workout_log_exercises_type_check
    check (exercise_type in ('strength', 'cardio')),
  add constraint workout_log_exercises_target_speed_check
    check (target_speed_kmh is null or (target_speed_kmh >= 0 and target_speed_kmh <= 100));

alter table public.workout_log_sets
  add column speed_kmh numeric(5,2),
  add column previous_speed_kmh numeric(5,2),
  add constraint workout_log_sets_speed_check
    check (speed_kmh is null or (speed_kmh >= 0 and speed_kmh <= 100)),
  add constraint workout_log_sets_previous_speed_check
    check (previous_speed_kmh is null or (previous_speed_kmh >= 0 and previous_speed_kmh <= 100));

grant update (speed_kmh) on public.workout_log_sets to authenticated;

create or replace function private.start_current_trainee_workout(p_program_day_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trainee_id uuid;
  v_existing_id uuid;
  v_workout_id uuid;
  v_exercise_log_id uuid;
  v_previous_exercise_id uuid;
  v_program record;
  v_exercise record;
begin
  if (select auth.uid()) is null
    or (select private.auth_user_role()) is null
    or (select private.auth_user_role()) not in ('admin', 'trainee') then
    raise exception 'Not authorized';
  end if;

  v_trainee_id := (select private.current_trainee_id());
  if v_trainee_id is null then
    raise exception 'Trainee account is not linked';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_trainee_id::text, 0));

  select workout.id
  into v_existing_id
  from public.workout_logs as workout
  where workout.trainee_id = v_trainee_id
    and workout.status = 'in_progress'
  limit 1;

  if v_existing_id is not null then
    return v_existing_id;
  end if;

  select
    program.id as program_id,
    program.owner_id,
    program.trainee_id,
    program.name as program_name,
    program.goal as program_goal,
    program_day.id as program_day_id,
    program_day.name as day_name,
    program_day.day_order
  into v_program
  from public.program_days as program_day
  join public.workout_programs as program on program.id = program_day.program_id
  where program_day.id = p_program_day_id
    and program.trainee_id = v_trainee_id
    and program.status = 'active';

  if not found then
    raise exception 'Active workout day not found';
  end if;

  if not exists (
    select 1
    from public.program_exercises as exercise
    where exercise.program_day_id = v_program.program_day_id
  ) then
    raise exception 'Workout day has no exercises';
  end if;

  insert into public.workout_logs (
    owner_id, trainee_id, source_program_id, source_program_day_id,
    program_name, program_goal, day_name, day_order
  ) values (
    v_program.owner_id, v_program.trainee_id, v_program.program_id, v_program.program_day_id,
    v_program.program_name, v_program.program_goal, v_program.day_name, v_program.day_order
  )
  returning id into v_workout_id;

  for v_exercise in
    select *
    from public.program_exercises as exercise
    where exercise.program_day_id = v_program.program_day_id
    order by exercise.exercise_order
  loop
    v_previous_exercise_id := null;

    select previous_exercise.id
    into v_previous_exercise_id
    from public.workout_log_exercises as previous_exercise
    join public.workout_logs as previous_workout
      on previous_workout.id = previous_exercise.workout_log_id
    where previous_workout.trainee_id = v_trainee_id
      and previous_workout.status = 'completed'
      and (
        previous_exercise.source_program_exercise_id = v_exercise.id
        or lower(btrim(previous_exercise.exercise_name)) = lower(btrim(v_exercise.name))
      )
      and previous_exercise.exercise_type = v_exercise.exercise_type
    order by
      (previous_exercise.source_program_exercise_id = v_exercise.id) desc,
      previous_workout.completed_at desc
    limit 1;

    insert into public.workout_log_exercises (
      owner_id, workout_log_id, source_program_exercise_id, exercise_order,
      exercise_name, prescribed_sets, prescribed_reps, target_weight_kg,
      target_rir, rest_seconds, trainer_notes, exercise_group_id,
      exercise_type, target_speed_kmh
    ) values (
      v_program.owner_id, v_workout_id, v_exercise.id, v_exercise.exercise_order,
      v_exercise.name, v_exercise.sets, v_exercise.reps, v_exercise.target_weight_kg,
      v_exercise.target_rir, v_exercise.rest_seconds, v_exercise.notes,
      v_exercise.exercise_group_id, v_exercise.exercise_type, v_exercise.target_speed_kmh
    )
    returning id into v_exercise_log_id;

    insert into public.workout_log_sets (
      owner_id,
      workout_log_exercise_id,
      set_order,
      weight_kg,
      completed_reps,
      rir,
      previous_weight_kg,
      previous_reps,
      previous_rir,
      speed_kmh,
      previous_speed_kmh,
      is_completed
    )
    select
      v_program.owner_id,
      v_exercise_log_id,
      set_number,
      coalesce(previous_set.weight_kg, v_exercise.target_weight_kg),
      previous_set.completed_reps,
      coalesce(previous_set.rir, v_exercise.target_rir),
      previous_set.weight_kg,
      previous_set.completed_reps,
      previous_set.rir,
      coalesce(previous_set.speed_kmh, v_exercise.target_speed_kmh),
      previous_set.speed_kmh,
      false
    from generate_series(1, v_exercise.sets) as set_number
    left join public.workout_log_sets as previous_set
      on previous_set.workout_log_exercise_id = v_previous_exercise_id
      and previous_set.set_order = set_number
      and previous_set.is_completed;
  end loop;

  return v_workout_id;
end;
$$;

revoke all on function private.start_current_trainee_workout(uuid) from public, anon;
grant execute on function private.start_current_trainee_workout(uuid) to authenticated;

commit;
