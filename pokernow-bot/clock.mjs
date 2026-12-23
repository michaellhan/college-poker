// When a room's seats are shuffled: on the clock, at every multiple of `min` minutes (30: 11:30, 12:00, 12:30…), not so long
// after the last one. (Counted in UTC, which is the same marks in any time zone a whole number of hours, or half hours, away.)
// A mark that couldn't be kept (too few players, no game on, the bot down) is let go after SHUFFLE_LATE, so seats never
// move at some odd time: the next one is the next mark.
const SHUFFLE_LATE = 5 * 60000;
export function shuffleDue(last, now, min) {
  const every = min * 60000, mark = Math.floor(now / every) * every;
  return last < mark && now - mark < SHUFFLE_LATE;
}
