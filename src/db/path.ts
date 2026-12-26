// No imports on purpose: the 30 s poll reads this without loading drizzle.
export function dbPath(): string {
  return (
    process.env.KHARCHA_MINI_DB ??
    `${process.env.HOME}/Desktop/code/kharcha-mini/data/kharcha-mini.db`
  );
}
