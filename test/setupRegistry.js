// Ensure any SQLite connections opened by the current test suite are cleanly
// closed before UfooTestEnvironment deletes the suite's temporary UFOO_HOME.
afterAll(() => {
  try {
    const { closeAllDbs } = require("../src/storage/db");
    closeAllDbs();
  } catch {
    // storage module may not have been loaded
  }
});
