// Preloaded via NODE_OPTIONS=--import by `guardrails check` (TEST-6).
// Shifts the real clock forward; vi.useFakeTimers()/setSystemTime still win.
const years = Number(process.env.GUARDRAILS_CLOCK_SHIFT_YEARS || 0);
if (years && !globalThis.__guardrailsClockShift) {
  const RealDate = globalThis.Date;
  const offset = Math.round(years * 365.25 * 864e5);
  function ShiftedDate(...args) {
    if (!new.target) return new RealDate(RealDate.now() + offset).toString();
    // new.target keeps `class X extends Date` instances on their own prototype.
    return Reflect.construct(RealDate, args.length ? args : [RealDate.now() + offset], new.target);
  }
  ShiftedDate.prototype = RealDate.prototype;
  ShiftedDate.now = () => RealDate.now() + offset;
  ShiftedDate.parse = RealDate.parse;
  ShiftedDate.UTC = RealDate.UTC;
  Object.defineProperty(ShiftedDate, Symbol.hasInstance, { value: (x) => x instanceof RealDate });
  // Date.prototype.constructor must not hand a test the unshifted Date.
  Object.defineProperty(RealDate.prototype, 'constructor', { value: ShiftedDate, writable: true, configurable: true });
  globalThis.Date = ShiftedDate;
  // Intl formats "now" when given no date; move that too. Known gaps: performance.timeOrigin stays real (tests and vitest use it for elapsed time).
  const dtf = globalThis.Intl?.DateTimeFormat?.prototype;
  const fmt = dtf && Object.getOwnPropertyDescriptor(dtf, 'format');
  if (fmt?.get) {
    // One wrapper per formatter, as natively, so `f.format === f.format` still holds.
    const wrapped = new WeakMap();
    Object.defineProperty(dtf, 'format', {
      ...fmt,
      get() {
        const bound = fmt.get.call(this);
        if (!wrapped.has(bound)) wrapped.set(bound, (d) => bound(d === undefined ? RealDate.now() + offset : d));
        return wrapped.get(bound);
      },
    });
  }
  const parts = dtf?.formatToParts;
  if (parts) {
    Object.defineProperty(dtf, 'formatToParts', {
      value: function formatToParts(d) { return parts.call(this, d === undefined ? RealDate.now() + offset : d); },
      writable: true, configurable: true,
    });
  }
  globalThis.__guardrailsClockShift = offset;
}
