/**
 * A single-context stand-in for navigator.locks: exclusive locks only. A lock is released when its
 * callback's promise settles; `ifAvailable` requests get `null` while another holder has it.
 */
export function createLockManager() {
  const held = new Set();
  return {
    held,
    async request(name, options, callback) {
      if (typeof options === "function") [callback, options] = [options, {}];
      if (held.has(name)) {
        if (options.ifAvailable) return callback(null);
        throw new Error("The fake lock manager does not queue waiting requests.");
      }
      held.add(name);
      try {
        return await callback({ name, mode: "exclusive" });
      } finally {
        held.delete(name);
      }
    },
  };
}
