// Cardio exercises (migration 034). A cardio exercise runs in rounds: its
// `sets` are the rounds, every logged set row is one round, and the trainee
// types only the speed. Speed lives in its own columns (speed_kmh), never in
// weight_kg, so weight records and comparisons cannot pick it up.

export const CARDIO = "cardio";
export const STRENGTH = "strength";
export const SPEED_UNIT = "קמ״ש";
export const MAX_SPEED_KMH = 100;

export function isCardio(exercise) {
  return exercise?.exercise_type === CARDIO;
}

// "12 קמ״ש", or null when no speed was entered.
export function speedText(value) {
  if (value === null || value === undefined || value === "") return null;
  return `${Number(value)} ${SPEED_UNIT}`;
}

export function roundsText(count) {
  return Number(count) === 1 ? "סבב אחד" : `${count} סבבים`;
}

// The trainer's target in one line: "5 סבבים · 10 קמ״ש".
export function cardioTargetText(rounds, targetSpeed) {
  return [roundsText(rounds), speedText(targetSpeed)].filter(Boolean).join(" · ");
}
