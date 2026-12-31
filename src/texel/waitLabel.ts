const list = new Intl.ListFormat("en");

/** What a waiting chat shows, given the clients Texel says hold the GPU. */
export function gpuWaitLabel(blockedBy: readonly string[]): string {
  const names = [...new Set(blockedBy)].map((client) =>
    client === "euler" ? "another chat" : capitalize(client),
  );
  if (!names.length) return "Waiting for the GPU";
  const verb = names.length === 1 ? "is" : "are";
  return `Waiting for the GPU · ${capitalize(list.format(names))} ${verb} using it`;
}

const capitalize = (text: string) =>
  text.charAt(0).toUpperCase() + text.slice(1);
