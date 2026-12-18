import readline from "node:readline";

/**
 * Prompt for a sensitive secret (like a password) with masked or hidden echo.
 *
 * Requirements:
 * 1. In a TTY: reads characters in raw mode and masks them with '*' (or suppresses echo).
 * 2. Handles backspace, carriage return, and newline cleanly.
 * 3. Restores TTY state on completion, Ctrl+C, or error.
 * 4. In a non-TTY environment: rejects with a clear error advising the user to configure
 *    system keychain or EMAIL_PASSWORD environment variable.
 *
 * @param {string} promptText
 * @param {object} [options]
 * @param {NodeJS.ReadableStream} [options.input]
 * @param {NodeJS.WritableStream} [options.output]
 * @returns {Promise<string>}
 */
export async function askSecret(promptText, options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;

  const isTTY = Boolean(input.isTTY && output.isTTY);

  if (!isTTY) {
    throw new Error(
      "Interactive password entry is not supported in non-TTY environments. " +
      "Please configure your system credentials or set the EMAIL_PASSWORD environment variable."
    );
  }

  return new Promise((resolve, reject) => {
    output.write(promptText);

    let password = "";
    const wasRaw = Boolean(input.isRaw);

    function cleanup() {
      if (input.setRawMode) {
        input.setRawMode(wasRaw);
      }
      input.removeListener("data", onData);
      input.pause();
    }

    function onData(chunk) {
      const str = chunk.toString("utf-8");

      for (let i = 0; i < str.length; i++) {
        const char = str[i];

        // Ctrl+C
        if (char === "\u0003") {
          cleanup();
          output.write("\n");
          const err = new Error("User cancelled password input");
          err.code = "USER_CANCEL";
          return reject(err);
        }

        // Enter (CR or LF)
        if (char === "\r" || char === "\n") {
          cleanup();
          output.write("\n");
          return resolve(password);
        }

        // Backspace / Delete
        if (char === "\u0008" || char === "\u007f") {
          if (password.length > 0) {
            password = password.slice(0, -1);
            output.write("\b \b");
          }
          continue;
        }

        // Ignore other escape / control characters
        if (char.charCodeAt(0) < 32) {
          continue;
        }

        // Regular character
        password += char;
        output.write("*");
      }
    }

    if (input.setRawMode) {
      input.setRawMode(true);
    }
    input.resume();
    input.on("data", onData);
  });
}
