// Home Assistant colors the 24 x 24 path to match the sidebar theme.
const path =
  "M18.1 3.36A10.5 10.5 0 1 0 20.64 5.9L19.18 7.36A8.5 8.5 0 1 1 16.64 4.82ZM15.18 6.33A6.5 6.5 0 1 0 17.67 8.82L16.16 10.33A4.5 4.5 0 1 1 13.67 7.84ZM12.58 10.01A2.1 2.1 0 1 0 13.99 11.42L21.71 3.71A1 1 0 0 0 20.29 2.29Z";
window.customIcons ??= {};
window.customIcons.radarcal = {
  getIcon: async (name) => (name === "radar" ? { path } : undefined),
};
