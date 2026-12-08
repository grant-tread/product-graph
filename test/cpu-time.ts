// CPU time (user + system) of a synchronous call, in ms. Unlike wall-clock time it does not grow when the machine is busy.
export function cpuMs(fn: () => unknown): number {
  const before = process.cpuUsage();
  fn();
  const used = process.cpuUsage(before);
  return (used.user + used.system) / 1000;
}
