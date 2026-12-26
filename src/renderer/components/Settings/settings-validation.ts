export function boundedInteger(value: string, min: number, max: number): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, Math.round(number))) : min;
}
export function canAddScheme(name: string, existing: string[]): boolean {
  return !!name.trim() && !existing.some(value => value.toLocaleLowerCase() === name.trim().toLocaleLowerCase());
}
