import { privateNames } from "./private-names";

/** Read verified folder names offline, look up missing names, or explicitly assign a first name. */
export const {
  read: readFolderNames,
  refresh: refreshFolderNames,
  assign: assignFolderName,
} = privateNames("folder");
