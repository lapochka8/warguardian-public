import { z } from 'zod';

/**
 * The accounts a game server keeps itself: the players it lets in by name,
 * each with an in-game access level. Project Zomboid keeps one account per
 * player. A server that is not open to everyone admits only these.
 *
 * Adding and removing goes over the game connection. The list is read from
 * the game host, so a server without file access adds and removes by name
 * without a list.
 */

/** An account name a command may carry. */
export const nativeAccountName = z
  .string()
  .regex(/^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/);

/**
 * A password for a new account. It goes to the game server in one quoted
 * argument, so it holds no space, quote, backslash or semicolon and does
 * not start with a hyphen. WarGuardian never stores it.
 */
export const nativeAccountPassword = z
  .string()
  .regex(/^[^\s"\\;\p{Cc}-][^\s"\\;\p{Cc}]{0,63}$/u);

export const nativeAccountLimit = 5_000;

export const nativeAccount = z.object({
  name: z.string().max(64),
  /** The access level as the server names it, such as `admin` or `banned`. */
  level: z.string().max(40),
  /** The Steam account the server tied to the name, when it holds one. */
  steamId: z
    .string()
    .regex(/^7656119\d{10}$/)
    .optional(),
});
export type NativeAccount = z.infer<typeof nativeAccount>;

/** The accounts as `GET /api/native/host?resource=accounts` returns them. */
export const nativeAccountsView = z.object({
  accounts: z.array(nativeAccount).max(nativeAccountLimit),
});
export type NativeAccountsView = z.infer<typeof nativeAccountsView>;

/** The level of an account that may not join. */
export const nativeBannedLevel = 'banned';
