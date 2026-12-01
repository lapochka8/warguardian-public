import { z } from 'zod';

/**
 * World options: the rules of a game world that the server keeps in a file
 * and reads when it starts. The file describes itself, so the form is drawn
 * from what the host read: each option with its kind, its range or choices
 * and the value it holds. A game whose host has `worldOptions` shows them
 * on the Settings tab.
 */

export const nativeWorldOptionKinds = [
  'toggle',
  'whole',
  'decimal',
  'choice',
  'text',
] as const;
export type NativeWorldOptionKind = (typeof nativeWorldOptionKinds)[number];

/** An option name, with the name of its group before a dot. */
export const nativeWorldOptionKey =
  /^[A-Za-z_][A-Za-z0-9_]{0,79}(?:\.[A-Za-z_][A-Za-z0-9_]{0,79})?$/;
export const nativeWorldOptionLimit = 2_000;
export const nativeWorldOptionTextLimit = 2_000;

export const nativeWorldOption = z.object({
  key: z.string().regex(nativeWorldOptionKey),
  /** The group the file puts the option in. Null at the top. */
  group: z.string().max(80).nullable(),
  kind: z.enum(nativeWorldOptionKinds),
  value: z.string().max(nativeWorldOptionTextLimit),
  min: z.number().optional(),
  max: z.number().optional(),
  choices: z
    .array(z.object({ value: z.string().max(12), label: z.string().max(120) }))
    .max(100)
    .optional(),
  /** What the file says about the option. */
  note: z.string().max(400).optional(),
});
export type NativeWorldOption = z.infer<typeof nativeWorldOption>;

export const nativeWorldOptionsView = z.object({
  /** The digest of the file the options were read from. */
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  options: z.array(nativeWorldOption).max(nativeWorldOptionLimit),
});
export type NativeWorldOptionsView = z.infer<typeof nativeWorldOptionsView>;

/** The changed options of one save, by name. */
export const nativeWorldOptionValues = z
  .record(
    z.string().regex(nativeWorldOptionKey),
    z.string().max(nativeWorldOptionTextLimit),
  )
  .refine((values) => {
    const count = Object.keys(values).length;
    return count > 0 && count <= nativeWorldOptionLimit;
  });

/** Characters no text value may hold: they would end the value in the file. */
const unsafe = /[\p{Cc}"\\]/u;

/**
 * The value of an option as the file takes it, or null for a value the
 * option does not allow.
 */
export function nativeWorldOptionValue(
  option: Pick<NativeWorldOption, 'kind' | 'min' | 'max' | 'choices'>,
  value: string,
): string | null {
  const text = value.trim();
  switch (option.kind) {
    case 'toggle':
      return text === 'true' || text === 'false' ? text : null;
    case 'choice':
      return option.choices?.some((choice) => choice.value === text)
        ? text
        : null;
    case 'whole':
    case 'decimal': {
      if (
        !(
          option.kind === 'whole'
            ? /^-?\d{1,10}$/
            : /^-?\d{1,10}(?:\.\d{1,6})?$/
        ).test(text)
      )
        return null;
      const number = Number(text);
      return number >= (option.min ?? -2_147_483_648) &&
        number <= (option.max ?? 2_147_483_647)
        ? text
        : null;
    }
    case 'text':
      return text.length <= nativeWorldOptionTextLimit && !unsafe.test(text)
        ? text
        : null;
  }
}
