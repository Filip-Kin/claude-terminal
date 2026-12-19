// The one source of the upload limit. The server (server.ts, app-server.ts) and the page
// (uploads.ts, bgfetch.ts) import it; sw.js cannot, so server.ts stamps the label into it.
export const MAX_UPLOAD_BYTES = 1024 ** 3; // 1 GB
export const MAX_UPLOAD_LABEL = "1 GB";
export const FILE_TOO_LARGE = `file over ${MAX_UPLOAD_LABEL}`;
