export function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error("Missing configuration: " + key);
  return value;
}
