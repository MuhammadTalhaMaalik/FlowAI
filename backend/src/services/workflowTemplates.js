/**
 * Platform-aware workflow templates.
 *
 * A template is a declarative list of steps. Each step references a "strategy"
 * (a named lookup like `productCard` or `addToCart`) rather than a hardcoded
 * selector. The executor resolves strategies against the site profile + a
 * per-platform selector library at runtime, with AI fallback when nothing
 * matches.
 *
 * Resolution order:
 *   1. Platform-specific library (Shopify, WooCommerce, ...)
 *   2. Generic semantic library (text-based + structural, works across most stores)
 *   3. AI fallback (Gemini Flash, capped per workflow)
 */

/* -------------------------- selector libraries -------------------------- */

export const SHOPIFY_SELECTORS = {
  productCard: [
    "a[href*='/products/']:not([href*='collections']):not([href='/products'])",
    ".product-card a[href*='/products/']",
    ".product-grid a[href*='/products/']",
    ".grid__item a[href*='/products/']",
    ".collection-product a[href*='/products/']",
    "article a[href*='/products/']",
  ],
  addToCart: [
    "button[name='add']",
    "form[action*='/cart/add'] button[type='submit']",
    "button.product-form__cart-submit",
    "button[class*='add-to-cart']",
    "button[class*='add_to_cart']",
    "button[id*='AddToCart']",
  ],
  firstAvailableVariant: [
    ".product-form__option-selector input[type='radio']:not([disabled])",
    "fieldset[name*='option'] input[type='radio']:not([disabled])",
    "input[name*='option'][type='radio']:not([disabled])",
  ],
  cartLink: [
    "a[href='/cart']",
    "a[href*='/cart']:not([href*='/cart/add'])",
    "header a[href*='cart']",
  ],
  checkoutButton: [
    "button[name='checkout']",
    "input[name='checkout']",
    "a[href*='/checkout']",
    ".cart__checkout-button",
  ],
};

export const WOOCOMMERCE_SELECTORS = {
  productCard: [
    "ul.products li.product a.woocommerce-loop-product__link",
    ".products .product a[href*='/product/']",
    "a[href*='/product/']:not([href*='product-category'])",
    ".wc-block-grid__product-link",
  ],
  addToCart: [
    "button.single_add_to_cart_button",
    "button[name='add-to-cart']",
    "input[name='add-to-cart']",
    "button.wc-block-components-product-button__button",
    "button[class*='add_to_cart_button']",
  ],
  firstAvailableVariant: [
    "table.variations select:first-of-type",
    ".variations select",
    ".wc-block-components-product-variations select",
  ],
  cartLink: [
    "a.cart-contents",
    "a[href*='/cart/']:not([href*='add-to-cart'])",
    "a[class*='cart']:not([class*='add'])",
  ],
  checkoutButton: [
    "a.checkout-button",
    "a.wc-proceed-to-checkout",
    "a[href*='/checkout']",
    "button[name='proceed']",
  ],
};

/**
 * Generic semantic library — text-based + structural selectors that work
 * across most e-commerce platforms regardless of theme/framework. Used when
 * the platform is unknown OR as a final layer before AI fallback.
 */
export const GENERIC_SELECTORS = {
  productCard: [
    // URL-pattern based (covers Shopify, Woo, Magento, BigCommerce, automationexercise, custom)
    "a[href*='/product_details/']",
    "a[href*='/product/']:not([href*='category']):not([href*='collection'])",
    "a[href*='/products/']:not([href*='collections'])",
    "a[href*='/p/']:not([href$='/p/'])",
    "a[href*='/item/']",
    // Class-pattern based
    "[class*='product-card'] a",
    "[class*='product-item'] a",
    "[class*='product-grid'] a:not([href*='category'])",
    "article[class*='product'] a",
    // Last resort: any anchor inside a product-ish container
    "[class*='product'] a:not([href*='category']):not([href*='collection']):not([href='#'])",
  ],
  addToCart: [
    // <button> class/name based
    "button[name*='add'][name*='cart' i]",
    "button[name='add-to-cart']",
    "button[class*='add-to-cart' i]",
    "button[class*='addtocart' i]",
    "button[id*='add-to-cart' i]",
    "button.cart",
    "button[class*='cart-btn']",
    // <a> styled as button (common on test sites + custom builds)
    "a[class*='add-to-cart' i]",
    "a[class*='addtocart' i]",
    "a.add-to-cart",
    "a[data-product-id][class*='cart']",
    // <input> form-submit
    "input[name='add-to-cart']",
    "input[value*='Add to cart' i]",
    // Text based (English variants — works on button OR a)
    "button:has-text('Add to cart')",
    "button:has-text('Add to Cart')",
    "button:has-text('Add to bag')",
    "button:has-text('Add to basket')",
    "button:has-text('Buy now')",
    "button:has-text('Order now')",
    "a:has-text('Add to cart')",
    "a:has-text('Add to Cart')",
    "a:has-text('Buy now')",
    // Form-action based
    "form[action*='cart'] button[type='submit']",
    "form[action*='cart'] input[type='submit']",
  ],
  firstAvailableVariant: [
    "select[name*='size' i]:not([disabled])",
    "select[name*='color' i]:not([disabled])",
    "select[name*='option' i]:not([disabled])",
    "select[name*='variant' i]:not([disabled])",
    "input[type='radio'][name*='size' i]:not([disabled])",
    "input[type='radio'][name*='color' i]:not([disabled])",
    "input[type='radio'][name*='option' i]:not([disabled])",
  ],
  cartLink: [
    "a[href='/cart']",
    "a[href$='/cart']",
    "a[href*='/view_cart']",
    "a[href*='/cart']:not([href*='add']):not([href*='ajax'])",
    "a[href*='/basket']",
    "a[href*='/bag']",
    "a[class*='cart-link']",
    "a[class*='cart-icon']",
    "a[aria-label*='cart' i]",
  ],
  checkoutButton: [
    "button[name*='checkout' i]",
    "a[href*='/checkout']",
    "a[href*='checkout']",
    "a[class*='checkout-button']",
    "a[class*='proceed-to-checkout']",
    "a[class*='check_out']",
    "button:has-text('Checkout')",
    "button:has-text('Check out')",
    "button:has-text('Proceed to checkout')",
    "button:has-text('Place order')",
    "a:has-text('Checkout')",
    "a:has-text('Check out')",
    "a:has-text('Proceed To Checkout')",
    "a:has-text('Proceed to checkout')",
  ],
  searchInput: [
    "input[name='q']:not([type='hidden'])",
    "input[type='search']",
    "input[name*='search' i]:not([type='hidden'])",
    "input[placeholder*='search' i]",
    "input[aria-label*='search' i]",
  ],
};

/* -------------------------- templates -------------------------- */

const REACH_CHECKOUT_STEPS = [
  { id: "go-to-category", type: "navigate", to: { role: "category", fallback: { role: "home" } } },
  { id: "click-product", type: "click", strategy: "productCard", waitAfter: 1500 },
  { id: "select-variant", type: "click", strategy: "firstAvailableVariant", optional: true, waitAfter: 400 },
  { id: "add-to-cart", type: "click", strategy: "addToCart", waitAfter: 2500 },
  { id: "go-to-cart", type: "navigate", to: { role: "cart", urlPath: "/cart" }, waitAfter: 1500 },
  { id: "click-checkout", type: "click", strategy: "checkoutButton", waitAfter: 3000 },
  { id: "verify-on-checkout", type: "assert", expect: { urlContains: "checkout" } },
];

const SEARCH_STEPS = [
  { id: "go-home", type: "navigate", to: { role: "home" } },
  { id: "fill-search", type: "fillStrategy", strategy: "searchInput", value: "shirt" },
  { id: "submit-search", type: "keypressStrategy", strategy: "searchInput", key: "Enter", waitAfter: 2000 },
  { id: "verify-results", type: "assert", expect: { urlContains: "search" } },
];

export const TEMPLATES = {
  shopify_reach_checkout: {
    name: "Shopify – reach checkout",
    platform: "shopify",
    goal: "checkout",
    description: "Find a product, add it to cart, reach checkout (stops before payment).",
    steps: REACH_CHECKOUT_STEPS,
  },
  shopify_search: {
    name: "Shopify – search",
    platform: "shopify",
    goal: "search",
    description: "Submit site search with a generic query and verify results.",
    steps: SEARCH_STEPS,
  },
  woocommerce_reach_checkout: {
    name: "WooCommerce – reach checkout",
    platform: "woocommerce",
    goal: "checkout",
    description: "Find a product, add it to cart, reach checkout (stops before payment).",
    steps: REACH_CHECKOUT_STEPS,
  },
  woocommerce_search: {
    name: "WooCommerce – search",
    platform: "woocommerce",
    goal: "search",
    description: "Submit site search with a generic query and verify results.",
    steps: SEARCH_STEPS,
  },
  generic_reach_checkout: {
    name: "Generic e-commerce – reach checkout",
    platform: "generic",
    goal: "checkout",
    description:
      "Platform-agnostic. Uses text-based and structural selectors that work across most storefronts. AI fallback handles outliers.",
    steps: REACH_CHECKOUT_STEPS,
  },
  generic_search: {
    name: "Generic e-commerce – search",
    platform: "generic",
    goal: "search",
    description: "Platform-agnostic search test.",
    steps: SEARCH_STEPS,
  },
};

/* -------------------------- selection -------------------------- */

/**
 * Pick all templates applicable to a site profile.
 *  - Known platform → that platform's templates
 *  - Unknown/generic → generic templates (text+structural selectors)
 *  - Only run generic templates if the profile shows a cart role exists (i.e. it's actually an e-com site)
 */
export function templatesForProfile(profile) {
  if (!profile) return [];
  const platform = profile.platform || "unknown";
  const result = [];

  for (const [id, tpl] of Object.entries(TEMPLATES)) {
    if (tpl.platform === platform) {
      result.push({ id, ...tpl });
    }
  }

  // If no platform-specific templates matched, fall back to generic ones —
  // but only if the profile looks like an e-com site (has a product or cart role).
  if (result.length === 0) {
    const looksLikeEcom =
      profile.pages_by_role &&
      (profile.pages_by_role.product || profile.pages_by_role.cart || profile.pages_by_role.category);
    if (looksLikeEcom || platform === "generic") {
      for (const [id, tpl] of Object.entries(TEMPLATES)) {
        if (tpl.platform === "generic") result.push({ id, ...tpl });
      }
    }
  }

  return result;
}

/**
 * Per-platform selector library. The executor will additionally try the
 * generic library as a second layer before AI fallback.
 */
export function selectorLibraryFor(platform) {
  switch (platform) {
    case "shopify": return SHOPIFY_SELECTORS;
    case "woocommerce": return WOOCOMMERCE_SELECTORS;
    default: return {};
  }
}

export { GENERIC_SELECTORS as GENERIC_LIBRARY };
