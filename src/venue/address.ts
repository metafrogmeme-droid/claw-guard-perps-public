// EVM addresses, for code that only works on an EVM venue. Venue addresses are plain strings
// (src/venue/types.ts); this is where a caller that needs 0x-hex says so.

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function isEvmAddress(value: string): value is `0x${string}` {
  return EVM_ADDRESS.test(value);
}

/** The address as 0x-hex, or an error naming what was expected. `what` says which address it is. */
export function evmAddress(value: string, what: string): `0x${string}` {
  if (!isEvmAddress(value))
    throw new Error(`${what} is not an EVM address; this command works on dreamDEX only`);
  return value;
}
