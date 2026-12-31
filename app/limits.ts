// The one source of the upload limit. The server (server.ts, app-server.ts) and the page
// (uploads.ts, bgfetch.ts) import it; sw.js cannot, so server.ts stamps the label into it.
export const MAX_UPLOAD_BYTES = 1024 ** 3; // 1 GB
export const MAX_UPLOAD_LABEL = "1 GB";
// A body shorter or longer than the file it carries. Its own status: a service worker gets no body with a bad one.
export const INCOMPLETE_STATUS = 422;
export const FILE_INCOMPLETE = "file arrived incomplete";
export const FILE_EMPTY = "file is empty";
export const FILE_TOO_LARGE = `file over ${MAX_UPLOAD_LABEL}`;
