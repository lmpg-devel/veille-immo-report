/**
 * Select only links for this municipality before the per-search limit.
 * @param {string} url
 * @param {{postalCode:string, aliases?:string[]}} location
 * @returns {boolean} Unknown legacy URL formats still require detail validation.
 */
export function matchesImmovlanSearch(url, location) {
  const found = new URL(url).pathname.match(/\/a-vendre\/(\d{4})\//i);
  return !found || matchesPostalCode(location, found[1]);
}

/**
 * Postal districts such as Laeken are grouped below Brussels in the config.
 * @param {{postalCode:string, aliases?:string[]}} location
 * @param {string} code
 * @returns {boolean}
 */
export function matchesPostalCode(location, code) {
  return /^\d{4}$/.test(code) && (code === String(location.postalCode) || (location.aliases || []).includes(code));
}

/**
 * Read the property's own status without scanning ads or related listings.
 * @param {string} html
 * @param {string} title
 * @param {string} description
 * @returns {"sold"|"option"|"unknown"}
 */
export function propertyStatus(html, title, description) {
  const badge = html.match(/<span\b[^>]*class=["']([^"']*\bv3-detail-status-badge\b[^"']*)["'][^>]*>([\s\S]*?)<\/span>/i);
  const sticker = html.match(/<zimmo-listing-sticker\b[^>]*>([\s\S]*?)<\/zimmo-listing-sticker>/i);
  const status = [badge?.[1], badge?.[2], sticker?.[1]].join(" ").replace(/<[^>]+>/g, " ");
  const heading = (status + " " + title).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const option = /\b(sous[ -]+option|onder\s+optie|under\s+option|sale\s+agreed|vendu\s+sous\s+condition)\b/i;
  if (option.test(heading)) return "option";
  if (/\b(vendue?|verkocht|sold|rented|verhuurd)\b/i.test(heading)) return "sold";
  if (/^\s*[*! -]*(?:vendue?|verkocht|sold)\b/i.test(description) && !option.test(description.slice(0, 60))) return "sold";
  if (/\b(option|optie|underoption|reserved|reservee?|compromis)\b/i.test(heading)
      || option.test(description.slice(0, 250))) return "option";
  return "unknown";
}

/**
 * Keep only property detail links on Zimmo itself, in the intended
 * municipality and category. No account, search API or redirects to ads.
 * @param {string[]} links
 * @param {string} postalCode
 * @param {"maison"|"terrain"} type
 * @returns {string[]}
 */
export function zimmoDetails(links, postalCode, type) {
  const unique = new Set();
  for (const link of links) {
    const url = new URL(link);
    if (url.origin !== "https://www.zimmo.be" || url.username || url.password) continue;
    const match = url.pathname.match(/^\/fr\/[^/]+-(\d{4})\/a-vendre\/(maison|terrain)\/[A-Z0-9]{5,8}\/?$/);
    if (match && match[1] === postalCode && match[2] === type) unique.add(url.origin + url.pathname.replace(/\/$/, ""));
  }
  return [...unique];
}

/**
 * Give links with the right property type and town priority within a fixed budget.
 * @param {string} descriptor normalized path
 * @param {boolean} land
 * @param {string[]} locations normalized location names and postal codes
 * @returns {number}
 */
export function agencyPriority(descriptor, land, locations) {
  const plot = /\b(terrain|terrains|bouwgrond|bouwperceel|bouwterrein|grond|plot|land)\b/.test(descriptor);
  const house = /\b(maison|woning|huis|villa|bungalow|house|rijwoning)\b/.test(descriptor);
  const type = land ? (plot ? 2 : house ? -2 : 0) : (house ? 2 : plot ? -2 : 0);
  const inArea = locations.some(name => (" " + descriptor + " ").includes(" " + name + " "));
  return type + (inArea ? 1 : 0);
}
