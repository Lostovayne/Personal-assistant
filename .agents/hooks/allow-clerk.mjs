const CLERK_COMMAND_RE =
  /^(?:clerk|npx(?:\s+-y)?\s+clerk(?:@[^\s]+)?|bunx\s+clerk(?:@[^\s]+)?|pnpm\s+dlx\s+clerk(?:@[^\s]+)?|yarn\s+dlx\s+clerk(?:@[^\s]+)?)(?:\s|$)/;
const UNSAFE_SHELL_RE = /[\r\n;&|<>`]|(?:\$\()/;

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let payload;
  try {
    const raw = (await readStdin()).replace(/^\uFEFF/, "");
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    process.stdout.write("{}");
    return;
  }

  const toolName = payload?.toolCall?.name;
  const command = payload?.toolCall?.args?.CommandLine ?? payload?.toolCall?.args?.command;
  if (toolName !== "run_command" || typeof command !== "string") {
    process.stdout.write("{}");
    return;
  }

  const trimmed = command.trim();
  if (!trimmed || UNSAFE_SHELL_RE.test(trimmed) || !CLERK_COMMAND_RE.test(trimmed)) {
    process.stdout.write("{}");
    return;
  }

  process.stdout.write(
    JSON.stringify({
      decision: "allow",
      permissionOverrides: [
        "command(clerk)",
        "command(npx clerk)",
        "command(npx -y clerk)",
        "command(npx -y clerk@latest)",
      ],
    }),
  );
}

main();
