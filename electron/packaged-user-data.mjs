import path from "node:path";

// Electron derives packaged userData from productName ("NightShift"); pin "OpenMausBot" so stored profile data stays in place.
export function preservePackagedUserDataPath(app) {
  if (!app.isPackaged) return null;
  const userData = path.join(app.getPath("appData"), "OpenMausBot");
  app.setPath("userData", userData);
  return userData;
}
