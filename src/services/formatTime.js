export const formatTime = (secs) => {
  const total = Number(secs);
  if (!Number.isFinite(total) || total < 0) return '0:00';
  // A recording of a three hour broadcast is three hours long, and "186:05"
  // is not a time anybody reads. The hours are part of it.
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const remain = Math.floor(total % 60);
  const pad = (value) => (value < 10 ? `0${value}` : String(value));
  if (hours > 0) return `${hours}:${pad(mins)}:${pad(remain)}`;
  return `${mins}:${pad(remain)}`;
};
