import {
  folder_names_request,
  tag_names_request,
  verify_folder_names_reply,
  verify_tag_names_reply,
} from "../../../target/browser-store/openpaper_browser";
import type { Binding } from "./confirmed";

/** The selected ID type determines the wire fields, endpoint and verifier together. */
export const nameProtocols = {
  folder: {
    plural: "folders",
    title: "Folder",
    request: folder_names_request,
    verify: verify_folder_names_reply,
  },
  tag: {
    plural: "tags",
    title: "Tag",
    request: tag_names_request,
    verify: verify_tag_names_reply,
  },
} as const;

export type NameSelection = {
  binding: Binding;
  kind: keyof typeof nameProtocols;
};
