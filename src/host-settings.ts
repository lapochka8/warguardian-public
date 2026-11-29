import { AgentError } from './errors';
import { bohemiaHostSettings } from './games/bohemia-host';
import { rustHostSettings } from './games/rust-host';

/** Check host settings against the schema of the profile before they are saved. */
export function validHostSettings(
  profile: 'battleye' | 'rust',
  settings: Record<string, unknown>,
): void {
  const schema = profile === 'rust' ? rustHostSettings : bohemiaHostSettings;
  const parsed = schema.safeParse(settings);
  if (!parsed.success)
    throw new AgentError(
      400,
      'not-configured',
      `The host settings are not usable: ${parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || 'file'}: ${issue.message}`)
        .join(', ')}`,
    );
}
