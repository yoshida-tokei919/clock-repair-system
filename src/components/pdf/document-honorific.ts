/** Format a customer-facing PDF name without carrying over stored honorifics. */
export function formatDocumentHonorific(
  value: string | undefined,
  honorific: "様" | "御中",
  blank: string = honorific,
): string {
  const name = (value ?? "").trim().replace(/(?:\s*(?:様|御中))+$/, "").trim();
  return name ? `${name} ${honorific}` : blank;
}
