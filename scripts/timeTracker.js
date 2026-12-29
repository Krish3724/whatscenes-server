// Time tracker accounts. Run on a machine whose .env points at the right database.
//
//   node scripts/timeTracker.js setup <users.json>             show what would happen
//   node scripts/timeTracker.js setup <users.json> --confirm   create collections, accounts and categories
//   node scripts/timeTracker.js reset-password <login> --confirm
//   node scripts/timeTracker.js add-others --confirm            the "Others" category, if it is missing
//
// setup only creates accounts when there are none, so running it again is harmless.
require("dotenv").config();

const fs = require("fs");
const mongoose = require("mongoose");

async function main() {
  const args = process.argv.slice(2);
  const confirmed = args.includes("--confirm");
  const [command, value] = args.filter((a) => a !== "--confirm");
  if (command !== "add-others" && (!["setup", "reset-password"].includes(command) || !value)) {
    throw new Error("Use: setup <users.json>, reset-password <login> or add-others");
  }
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is required");

  const { createCore } = await import("../src/timeTracker/core.js");
  const { mongoStore } = await import("../src/timeTracker/store.js");
  const { crypto } = await import("../src/timeTracker/crypto.js");
  const { defaultCategories } = await import("../src/timeTracker/defaults.js");

  await mongoose.connect(process.env.MONGODB_URI);
  const { host, name } = mongoose.connection;
  console.log(`Database "${name}" on ${host}`);

  const store = mongoStore(mongoose.connection);
  const core = createCore({ store, crypto });

  if (command === "setup") {
    const users = JSON.parse(fs.readFileSync(value, "utf8"));
    const existing = await store.all("users");
    if (existing.length) {
      console.log(`Already set up, with ${existing.length} accounts. Nothing to do.`);
    } else if (!confirmed) {
      console.log(`Would create the time_ collections and: ${users.map((u) => `${u.login} (${u.role})`).join(", ")}`);
      console.log("Nothing was changed. Add --confirm to do it.");
    } else {
      await store.prepare();
      const made = await core.seed({ users, categories: defaultCategories });
      console.log(`Created ${made.join(", ")}. You can now delete ${value}.`);
    }
  } else if (command === "add-others") {
    const names = (await store.all("categories")).filter((c) => c.active).map((c) => c.name);
    console.log(`Categories now: ${names.join(", ")}`);
    if (!confirmed) console.log("Nothing was changed. Add --confirm to add Others.");
    else console.log((await core.addOthers()) ? "Others is ready." : "Others was already there.");
  } else if (!confirmed) {
    console.log(`Would reset the password of ${value}. Nothing was changed. Add --confirm to do it.`);
  } else {
    const { login, password } = await core.rescue(value);
    console.log(`Temporary password for ${login}: ${password}`);
  }
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
