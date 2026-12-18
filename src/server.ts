import { createApp } from "./app.js";
import { createAuth } from "./auth.js";
import { openDatabase } from "./database.js";

const HOST = "127.0.0.1";
const PORT = 3000;

const db = openDatabase();
const auth = createAuth();
const app = createApp({ db, auth });

console.log("Local demo bearer tokens:");
for (const credential of auth.credentials) {
  console.log(`${credential.user.id} (${credential.user.role}): ${credential.token}`);
}

app.listen(PORT, HOST, () => {
  console.log(`Listening on http://${HOST}:${PORT}`);
});

export { db };
