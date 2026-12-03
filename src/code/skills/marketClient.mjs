import fs from "node:fs";
import path from "node:path";
import { resolveSource, installSkills, searchSkills } from "skills";

const [action, value, cwd] = JSON.parse(process.argv[2]);
const signal = AbortSignal.timeout(20_000);

try {
  if (action === "search") {
    const result = await searchSkills(value, { limit: 25, signal });
    console.log(JSON.stringify(result.skills));
  } else if (action === "preview") {
    const [repository, name] = value.split("@");
    const source = await resolveSource(repository, { cwd, signal });
    try {
      const skill = source.skills.find((entry) => entry.name === name);
      if (!skill || skill.duplicates?.length) throw new Error("The selected skill is missing or ambiguous.");
      const result = await installSkills(source, {
        cwd, signal, skills: [name], agents: ["universal"], mode: "copy",
        symlinks: "reject", duplicates: "error", telemetry: false,
      });
      if (result.failed.length || result.installed.length !== 1) {
        throw new Error(result.failed[0]?.message || "The selected skill could not be staged.");
      }
      const lock = JSON.parse(fs.readFileSync(path.join(cwd, "skills-lock.json"), "utf8"));
      if (!lock.skills?.[name]) throw new Error("The staged skill has no source record.");
      console.log(JSON.stringify({ name, description: skill.description, version: lock.version, entry: lock.skills[name] }));
    } finally {
      await source.dispose();
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
