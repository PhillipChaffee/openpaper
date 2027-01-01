import { privateNames } from "./private-names";

/** Read verified tag names offline, look up missing names, or explicitly assign a first name. */
export const {
  read: readTagNames,
  refresh: refreshTagNames,
  assign: assignTagName,
} = privateNames("tag");
