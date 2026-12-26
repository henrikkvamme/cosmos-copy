// A frame of the extension in an http: page, where the page has no clipboard. The worker holds the
// picture. A page that opens this file itself has no valid token and gets nothing.
import { writeJob } from "./write.js";

const token = location.hash.slice(1);
if (!document.hasFocus()) {
  window.focus();
  await new Promise((resolve) => {
    window.addEventListener("focus", resolve, { once: true });
    setTimeout(resolve, 300);
  });
}
await writeJob(token);
