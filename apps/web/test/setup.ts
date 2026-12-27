import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";
import { useUi } from "../src/store.ts";
afterEach(() => {
  cleanup();
  // the UI store is a module singleton: every test starts from the same view and preferences
  useUi.setState(useUi.getInitialState(), true);
  // views are linked by hash (#/runs …): start every test at the default view
  if (typeof window !== "undefined" && window.location.hash) window.history.replaceState(null, "", window.location.pathname + window.location.search);
});
