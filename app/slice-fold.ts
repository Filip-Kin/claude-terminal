// The next moment the browser has time, within half a second.
export const idle = (): Promise<void> => new Promise((done) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => done(), { timeout: 500 });
  else setTimeout(done, 16);
});
