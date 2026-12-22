/** The registered capabilities a worker has room for now. A worker cannot claim room for one it never registered. */
export const capabilitiesWithRoom = (
  registered: ReadonlyArray<string>,
  available: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> => (available === undefined ? registered : registered.filter((capability) => available.includes(capability)));

/** Whether a worker with these capabilities may do work that needs every one of `required`. */
export const hasCapabilities = (capabilities: ReadonlyArray<string>, required: ReadonlyArray<string>): boolean =>
  required.every((capability) => capabilities.includes(capability));
