export const browserTimeout = 15000;

// Some Playwright operations, including worker evaluation, do not accept timeout options.
export async function withinBrowserTimeout(operation, description) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Timed out waiting for " + description)),
          browserTimeout,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
