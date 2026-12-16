import "dotenv/config";
import { Daytona, type DaytonaV0Client } from "@daytona/sdk";

// Every Daytona client method is called through the v0 namespace.
async function main(): Promise<void> {
  const apiKey = process.env.DAYTONA_API_KEY;
  if (!apiKey) {
    throw new Error(
      "DAYTONA_API_KEY is not set. Create one at https://app.daytona.io/dashboard/keys and add it to your shell environment or .env file.",
    );
  }

  const daytona = new Daytona({ apiKey });
  let sandbox: Awaited<ReturnType<DaytonaV0Client["create"]>> | undefined;

  try {
    sandbox = await daytona.v0.create({ language: "typescript" });
    console.log(`Sandbox created: ${sandbox.id}`);

    const response = await sandbox.process.codeRun('console.log("Hello World!")');
    console.log(`Exit code: ${response.exitCode}`);
    console.log(`Output: ${response.result.trim()}`);
  } finally {
    if (sandbox) {
      await daytona.v0.delete(sandbox, 60, true);
      console.log(`Sandbox deleted: ${sandbox.id}`);
    }
    await daytona.close();
  }
}

await main();
