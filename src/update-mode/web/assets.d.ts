// Lets the page import PNG logos, which the build inlines as data URLs.
declare module "*.png" {
  const url: string;
  export default url;
}
