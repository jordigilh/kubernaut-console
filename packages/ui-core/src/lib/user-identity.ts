/** The canonical placeholder for a principal with no usable identity. */
export const UNKNOWN_USER = "Unknown user";

export function formatUserIdentity(name: string, email: string): string {
  const normalizedName = name.trim();
  const normalizedEmail = email.trim();

  if (normalizedName && normalizedEmail && normalizedName !== normalizedEmail) {
    return `${normalizedName} (${normalizedEmail})`;
  }

  return normalizedName || normalizedEmail || UNKNOWN_USER;
}
