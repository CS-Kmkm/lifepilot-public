// The publishing gate accepts only positively completed dependencies.
const results = process.argv.slice(2);
if (results.length === 0 || results.some(result => result !== "success")) {
  console.error("Required quality checks did not all succeed.");
  process.exit(1);
}
console.log("All required quality checks succeeded.");
