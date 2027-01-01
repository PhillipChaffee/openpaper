import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserStoreBinary } from "../../../tests/platform/web-offline/wasm.mjs";
import initializeStore from "../../../target/browser-store/openpaper_browser";
import { folderPanel } from "./folder-panel";
import { folderFilter } from "./folder-filter";
import { SessionRejected } from "./session";
import { Control, setup } from "./articles-fixture";
import {
  readFolderNames,
  refreshFolderNames,
  assignFolderName,
} from "./folder-names";

vi.mock("./folder-names", () => ({
  readFolderNames: vi.fn(),
  refreshFolderNames: vi.fn(),
  assignFolderName: vi.fn(),
}));

await initializeStore({ module_or_path: browserStoreBinary() });
const id = "550e8400-e29b-41d4-a716-000000000001";
const remote = {
  library: "library:" + id,
  server: "server:" + id,
  account: "account:" + id,
};
const binding = {
  remote,
  local: remote.library,
  device: "device:" + id,
  epoch: "incarnation:" + id,
  incarnation: "incarnation:" + id,
  last_sequence: 0,
};
const first = "folder:" + id;
const second = "folder:550e8400-e29b-41d4-a716-000000000002";
const ids = [first, second];
const title = "Essays <印刷> 📖";
const local = vi.mocked(readFolderNames);
const refresh = vi.mocked(refreshFolderNames);
const save = vi.mocked(assignFolderName);
const named = new Map([[first, title]]);
const failure = Error("private details");
beforeEach(() => {
  local.mockResolvedValue(new Map());
  refresh.mockResolvedValue(undefined);
  save.mockResolvedValue(undefined);
});
afterEach(() => vi.resetAllMocks());

/** Hold a cache or service response until a second view takes over.
 * @returns An awaitable result and the test's explicit signal.
 */
function held<T>() {
  let release: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    release = done;
  });
  return { promise, resolve: release };
}

/** A selected library with real controls, an instrumented transport and the wire validator.
 * @param signedIn - Whether the reader currently has a verified online identity.
 * @returns Mounted library, native control doubles, and selected view callbacks.
 */
function mount(signedIn = true) {
  const { root } = setup();
  const filter = folderFilter(
    new Control("input") as unknown as HTMLInputElement,
  );
  const anchor = filter.caption as unknown as Control;
  root.append(anchor);
  Object.assign(anchor, {
    after: (...nodes: Control[]) => {
      root.append(...nodes);
    },
  });
  const archive = {
    binding,
    identity: { ...remote, device: binding.device, epoch: binding.epoch },
    active: vi.fn(() => true),
    refresh: vi.fn(() => Promise.resolve()),
    download: vi.fn(() => Promise.resolve(true)),
    recheck: vi.fn(() => Promise.resolve()),
  };
  const repaint = vi.fn();
  const beforeFilterChange = vi.fn();
  const panel = folderPanel(
    {} as IDBDatabase,
    { binding, archive: signedIn ? archive : undefined },
    {
      panel: root as unknown as HTMLElement,
      library: {
        folderAnchor: filter.caption,
        folder: filter.select,
        updateFolders: filter.update,
      },
      repaint,
      beforeFilterChange,
    },
  );
  const choose = (value: string) => {
    const picker = root.at("select");
    picker.value = value;
    picker.onchange();
  };
  const submit = () => root.at("form").onsubmit({ preventDefault: vi.fn() });
  panel.update(ids);
  return {
    root,
    choose,
    submit,
    panel,
    archive,
    repaint,
    filter,
    beforeFilterChange,
  };
}

it("reads cached literal names offline and never offers a form or a network request", async () => {
  const { root, choose, panel, filter } = mount(false);
  local.mockResolvedValueOnce(named);
  choose(first);
  await panel.refresh();
  expect(root.find("form")).toHaveLength(0);
  expect(filter.select.value).toBe(first);
  expect(filter.scope()).toContain(title);
  expect(root.at("option", 2).textContent).toContain(title);
  expect(refresh).not.toHaveBeenCalled();
});

it("confirms a folder before accepting one name and reuses the existing selector", async () => {
  const { root, panel, choose, filter, submit } = mount();
  choose(first);
  const input = root.at("input");
  const form = root.at("form");
  expect(form.hidden).toBe(true);
  await panel.refresh();
  expect(form.hidden).toBe(false);
  for (const bad of ["", " leading", "trailing ", "📖".repeat(33)]) {
    input.value = bad;
    await submit();
    expect(root.at("output").textContent).toContain("128");
  }
  expect(input.focus).toHaveBeenCalledTimes(4);
  expect(save).not.toHaveBeenCalled();
  input.value = title;
  await panel.refresh();
  expect(input.value).toBe(title);
  Object.assign(document, { activeElement: input });
  await submit();
  expect(save.mock.calls[0]?.[2]).toEqual({ id: first, name: title });
  expect(form.hidden).toBe(true);
  expect(input.value).toBe("");
  expect(root.at("select").focus).toHaveBeenCalledOnce();
  expect(filter.select.value).toBe(first);
  expect(filter.scope()).toContain(title);
  expect(root.at("output").textContent).toContain("saved");
  await submit();
  expect(save).toHaveBeenCalledOnce();
  choose("root");
  expect(form.hidden).toBe(true);
  choose(second);
  expect(form.hidden).toBe(false);
  expect(root.at("output").textContent).toBe("");
});

it("discards an unsent draft on selection change and fences concurrent submissions", async () => {
  const { root, choose, panel, submit, filter } = mount();
  await panel.refresh();
  choose(first);
  const input = root.at("input");
  input.value = title;
  filter.select.value = second;
  await submit();
  expect(save).not.toHaveBeenCalled();
  choose(second);
  expect(input.value).toBe("");
  const wait = held<undefined>();
  save.mockReturnValueOnce(wait.promise);
  input.value = title;
  const sending = submit();
  await submit();
  expect(save).toHaveBeenCalledOnce();
  choose(first);
  wait.resolve(undefined);
  await sending;
  expect(filter.scope()).not.toContain(title);
  expect(root.at("output").textContent).toBe("");
  choose(second);
  expect(filter.scope()).toContain(title);
  expect(root.at("form").hidden).toBe(true);
});

it("keeps a failed assignment available for explicit retry and recovers a lost reply by lookup", async () => {
  const { root, panel, choose, submit, filter, archive } = mount();
  await panel.refresh();
  choose(first);
  const input = root.at("input");
  input.value = title;
  save.mockRejectedValueOnce(new SessionRejected());
  await submit();
  expect(archive.recheck).toHaveBeenCalledOnce();
  expect(input.value).toBe(title);
  expect(root.at("output").textContent).toContain("retry");
  save.mockRejectedValueOnce(failure);
  local.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(named);
  await submit();
  expect(filter.scope()).toContain(title);
  expect(root.at("form").hidden).toBe(true);
  expect(root.at("output").textContent).not.toContain(failure.message);
  expect(save).toHaveBeenCalledTimes(2);
});

it("keeps the offline picker usable when a server lacks the name endpoint", async () => {
  const { root, panel, choose, filter } = mount();
  refresh.mockRejectedValueOnce(failure);
  await panel.refresh();
  choose(first);
  expect(filter.scope()).toBe("Folder 1");
  expect(root.at("form").hidden).toBe(true);
  local.mockResolvedValueOnce(named);
  await panel.refresh();
  expect(filter.scope()).toContain(title);
  panel.update([]);
  await panel.refresh();
  expect(filter.folders()).toEqual([]);
  expect(filter.select.value).toBe("all");
});

it("suppresses superseded reads and a late response after switching accounts", async () => {
  const { panel, archive, choose, root, submit, filter } = mount();
  const wait = held<ReadonlyMap<string, string>>();
  local.mockReturnValueOnce(wait.promise);
  const older = panel.refresh();
  await panel.refresh();
  wait.resolve(named);
  await older;
  choose(first);
  expect(filter.scope()).toBe("Folder 1");
  expect(refresh).toHaveBeenCalledOnce();
  const writing = held<undefined>();
  save.mockReturnValueOnce(writing.promise);
  root.at("input").value = title;
  const result = submit();
  archive.active.mockReturnValue(false);
  writing.resolve(undefined);
  await result;
  expect(filter.scope()).toBe("Folder 1");
  expect(root.at("output").textContent).toBe("");
});

it("rechecks only an active session when lookup rejects its grant", async () => {
  const { panel, archive } = mount();
  refresh.mockRejectedValueOnce(new SessionRejected());
  await panel.refresh();
  expect(archive.recheck).toHaveBeenCalledOnce();
  refresh.mockRejectedValueOnce(failure);
  await panel.refresh();
  expect(archive.recheck).toHaveBeenCalledOnce();
  const pending = held<undefined>();
  const started = held<undefined>();
  refresh.mockImplementationOnce(async () => {
    started.resolve(undefined);
    await pending.promise;
    throw new SessionRejected();
  });
  const request = panel.refresh();
  await started.promise;
  archive.active.mockReturnValue(false);
  pending.resolve(undefined);
  await request;
  expect(archive.recheck).toHaveBeenCalledOnce();
});

it("retires controls before a user filter change and preserves them through name lookups", async () => {
  const { panel, choose, repaint, beforeFilterChange } = mount();
  await panel.refresh();
  expect(beforeFilterChange).not.toHaveBeenCalled();
  repaint.mockClear();
  choose(first);
  expect(beforeFilterChange).toHaveBeenCalledBefore(repaint);
  local.mockResolvedValue(named);
  await panel.refresh();
  expect(beforeFilterChange).toHaveBeenCalledOnce();
});
