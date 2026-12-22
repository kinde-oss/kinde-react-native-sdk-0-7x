/**
 * @kinde/js-utils builds its discovery timeout with `new DOMException(...)`.
 * React Native 0.73 has no global `DOMException`, so without this a discovery
 * request slower than 30 s throws a ReferenceError inside a timer and the
 * request never settles. Installed only when the runtime has none; it covers
 * what js-utils uses (`message`, `name`, `instanceof DOMException`), plus
 * `code` and the `ABORT_ERR`/`TIMEOUT_ERR` constants for other callers.
 */
type GlobalWithDOMException = { DOMException?: unknown };

const globalScope = globalThis as unknown as GlobalWithDOMException;

/** Legacy codes for the names that fetch and js-utils produce. */
const LEGACY_CODES: Record<string, number> = {
    AbortError: 20,
    TimeoutError: 23
};

if (typeof globalScope.DOMException === 'undefined') {
    class DOMExceptionPolyfill extends Error {
        static readonly ABORT_ERR = 20;
        static readonly TIMEOUT_ERR = 23;

        public name: string;

        constructor(message: string = '', name: string = 'Error') {
            super(message);
            this.name = name;
            // Keeps `instanceof` working for this class and for subclasses.
            Object.setPrototypeOf(this, new.target.prototype);
        }

        get code(): number {
            return LEGACY_CODES[this.name] ?? 0;
        }
    }
    globalScope.DOMException = DOMExceptionPolyfill;
}

export {};
