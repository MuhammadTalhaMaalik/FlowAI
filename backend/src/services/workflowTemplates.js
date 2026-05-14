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
    // Strong indicators first
    "input[type='search']",
    "input[name='q']:not([type='email']):not([type='hidden'])",
    "input[name='search']:not([type='hidden'])",
    // Search-named (excluding email/newsletter to avoid the common shared-form trap)
    "input[name*='search' i]:not([type='email']):not([type='hidden']):not([name*='subscribe' i])",
    "input[id*='search' i]:not([type='email']):not([type='hidden']):not([id*='subscribe' i])",
    "input[placeholder*='search' i]:not([type='email'])",
    "input[aria-label*='search' i]:not([type='email'])",
  ],

  searchSubmit: [
    "button#submit_search",
    "button[id*='search-submit' i]",
    "button[id*='submit-search' i]",
    "button[id*='search_submit' i]",
    "button[id*='submit_search' i]",
    "form[role='search'] button[type='submit']",
    "form[action*='search' i] button[type='submit']",
    "form[id*='search' i] button[type='submit']",
    "[class*='search-button']",
    "[class*='search-submit']",
    "[class*='search_btn']",
    "button[aria-label*='search' i]",
    "button:has-text('Search')",
  ],

  // Auth — email fields scoped to NOT match newsletter/footer email inputs
  loginEmail: [
    "[data-qa*='login-email' i]",
    "[data-testid*='login-email' i]",
    "form[action*='login' i] input[type='email']",
    "form[action*='signin' i] input[type='email']",
    "form[action*='login' i] input[name='email']",
    "[class*='login-form' i] input[type='email']",
    "[id*='login' i] input[type='email']",
    "input[type='email']:not([name*='subscribe' i]):not([name*='newsletter' i])",
  ],
  loginPassword: [
    "[data-qa*='login-password' i]",
    "[data-testid*='login-password' i]",
    "form[action*='login' i] input[type='password']",
    "form[action*='signin' i] input[type='password']",
    "[class*='login-form' i] input[type='password']",
    "[id*='login' i] input[type='password']",
    "input[type='password']",
  ],
  loginSubmit: [
    "[data-qa*='login-button' i]",
    "[data-qa*='login-submit' i]",
    "[data-testid*='login-submit' i]",
    "form[action*='login' i] button[type='submit']",
    "form[action*='login' i] input[type='submit']",
    "form[action*='signin' i] button[type='submit']",
    "[class*='login-form' i] button[type='submit']",
    "button:has-text('Login')",
    "button:has-text('Log in')",
    "button:has-text('Log In')",
    "button:has-text('Sign in')",
    "button:has-text('Sign In')",
    "input[type='submit'][value*='Login' i]",
    "input[type='submit'][value*='Sign in' i]",
  ],

  signupName: [
    "[data-qa*='signup-name' i]",
    "[data-qa*='register-name' i]",
    "[data-testid*='signup-name' i]",
    "form[action*='signup' i] input[name='name']",
    "form[action*='register' i] input[name='name']",
    "[class*='signup' i] input[name='name']",
    "[class*='register' i] input[name='name']",
    "input[name='fullname']:not([type='hidden'])",
    "input[name='full_name']:not([type='hidden'])",
    "input[name='username']:not([type='hidden'])",
    "input[name='name']:not([type='hidden'])",
    "input[placeholder*='full name' i]",
    "input[placeholder*='your name' i]",
  ],
  signupEmail: [
    "[data-qa*='signup-email' i]",
    "[data-qa*='register-email' i]",
    "[data-testid*='signup-email' i]",
    "form[action*='signup' i] input[type='email']",
    "form[action*='register' i] input[type='email']",
    "[class*='signup' i] input[type='email']",
    "[class*='register' i] input[type='email']",
    "input[type='email']:not([name*='subscribe' i]):not([name*='newsletter' i])",
  ],
  signupPassword: [
    "[data-qa*='signup-password' i]",
    "[data-qa*='register-password' i]",
    "[data-testid*='signup-password' i]",
    "form[action*='signup' i] input[type='password']",
    "form[action*='register' i] input[type='password']",
    "[class*='signup' i] input[type='password']",
    "[class*='register' i] input[type='password']",
    "input[type='password']",
  ],
  signupSubmit: [
    "[data-qa*='signup-button' i]",
    "[data-qa*='register-button' i]",
    "[data-qa*='signup-submit' i]",
    "[data-testid*='signup-submit' i]",
    "form[action*='signup' i] button[type='submit']",
    "form[action*='register' i] button[type='submit']",
    "form[action*='signup' i] input[type='submit']",
    "[class*='signup' i] button[type='submit']",
    "button:has-text('Sign Up')",
    "button:has-text('Sign up')",
    "button:has-text('Signup')",
    "button:has-text('Register')",
    "button:has-text('Create Account')",
    "button:has-text('Create account')",
    "button:has-text('Get Started')",
    "input[type='submit'][value*='Sign up' i]",
    "input[type='submit'][value*='Register' i]",
  ],
};

/* -------------------------- templates -------------------------- */

const CHECKOUT_VERIFY = {
  anyOf: [
    { urlContains: "checkout" },
    { urlContains: "order" },
    { urlContains: "billing" },
    { urlContains: "payment" },
    { textContains: "shipping address" },
    { textContains: "billing address" },
    { textContains: "payment method" },
    { textContains: "place order" },
  ],
};

const REACH_CHECKOUT_STEPS = [
  { id: "go-to-category", type: "navigate", to: { role: "category", fallback: { role: "home" } } },
  { id: "click-product", type: "click", strategy: "productCard", waitAfter: 1500 },
  { id: "select-variant", type: "click", strategy: "firstAvailableVariant", optional: true, waitAfter: 400 },
  { id: "add-to-cart", type: "click", strategy: "addToCart", waitAfter: 2500 },
  { id: "go-to-cart", type: "navigate", to: { role: "cart", urlPath: "/cart" }, waitAfter: 1500 },
  { id: "click-checkout", type: "click", strategy: "checkoutButton", waitAfter: 3000 },
  { id: "verify-on-checkout", type: "assert", expect: CHECKOUT_VERIFY },
];

// Search starts on the listings page where search inputs typically live,
// falling back to home if no category role is detected. We try clicking an
// explicit search button first (more reliable than Enter on sites with custom
// JS submit handlers), then fall back to pressing Enter on the input.
const SEARCH_STEPS = [
  { id: "go-listings", type: "navigate", to: { role: "category", fallback: { role: "home" } } },
  { id: "fill-search", type: "fillStrategy", strategy: "searchInput", value: "shirt" },
  { id: "click-search-button", type: "click", strategy: "searchSubmit", optional: true, waitAfter: 1500 },
  { id: "press-enter-fallback", type: "keypressStrategy", strategy: "searchInput", key: "Enter", waitAfter: 2000 },
  {
    id: "verify-results",
    type: "assert",
    expect: {
      anyOf: [
        { urlContains: "search" },
        { urlContains: "?q=" },
        { urlContains: "?query=" },
        { urlContains: "&q=" },
        { urlContains: "?search=" },
        { urlContains: "&search=" },
        { urlContains: "?keyword=" },
        { textContains: "results for" },
        { textContains: "search results" },
        { textContains: "searched products" }, // common pattern when search filters product listings
      ],
    },
  },
];

// Reusable login fragment — used standalone or as a prelude before checkout.
// Random email is intentional: signup creates a new account each run, then
// login uses those exact credentials. Both fields stamped at template-resolve
// time via env-style placeholders... or in practice, JS computes a fresh
// timestamp-based email when the template is shipped to the executor.
function freshTestCreds() {
  const stamp = Date.now();
  return {
    email: `flowai_${stamp}@example.com`,
    password: "FlowAI_TestPass_2026!",
    name: "FlowAI Tester",
  };
}

const SIGNUP_STEPS = (creds) => [
  {
    id: "go-to-signup",
    type: "navigate",
    to: { role: "account", urlPath: "/signup", fallback: { urlPath: "/login" } },
  },
  { id: "fill-name", type: "fillStrategy", strategy: "signupName", value: creds.name, optional: true },
  { id: "fill-email", type: "fillStrategy", strategy: "signupEmail", value: creds.email },
  { id: "fill-password", type: "fillStrategy", strategy: "signupPassword", value: creds.password, optional: true },
  { id: "click-submit", type: "click", strategy: "signupSubmit", waitAfter: 3500 },
  {
    // Tighter verification — generic "logout" / "log out" text is too noisy
    // (footer links can match even on un-submitted forms). We require either
    // explicit confirmation text OR clear navigation away from the auth flow.
    id: "verify-registration",
    type: "assert",
    expect: {
      anyOf: [
        { textContains: "account created" },
        { textContains: "registration successful" },
        { textContains: "successfully registered" },
        { textContains: "verify your email" },
        { textContains: "verification email" },
        { textContains: "confirmation email" },
        { textContains: "check your email" },
        { textContains: "welcome to" },
        // Navigated away from ALL auth pages — strongest "we're done" signal
        {
          allOf: [
            { urlNotContains: "/signup" },
            { urlNotContains: "/register" },
            { urlNotContains: "/sign-up" },
            { urlNotContains: "/sign_up" },
            { urlNotContains: "/login" },
            { urlNotContains: "/signin" },
            { urlNotContains: "/sign-in" },
          ],
        },
      ],
    },
  },
];

const LOGIN_STEPS = (creds) => [
  {
    id: "go-to-login",
    type: "navigate",
    to: { role: "account", urlPath: "/login", fallback: { urlPath: "/signin" } },
  },
  { id: "fill-email", type: "fillStrategy", strategy: "loginEmail", value: creds.email },
  { id: "fill-password", type: "fillStrategy", strategy: "loginPassword", value: creds.password },
  { id: "click-submit", type: "click", strategy: "loginSubmit", waitAfter: 3500 },
  {
    id: "verify-login",
    type: "assert",
    expect: {
      anyOf: [
        { textContains: "logout" },
        { textContains: "log out" },
        { textContains: "sign out" },
        { textContains: "welcome" },
        { textContains: "logged in as" },
        { textContains: "logged in" },
        { textContains: "my account" },
        { textContains: "dashboard" },
        { textContains: "hello, " },
        { textContains: "hi, " },
        { urlContains: "account" },
        { urlContains: "dashboard" },
        { urlContains: "profile" },
        // Navigated away from the login page is a positive signal too
        {
          allOf: [
            { urlNotContains: "/login" },
            { urlNotContains: "/signin" },
            { urlNotContains: "/sign-in" },
          ],
        },
      ],
    },
  },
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

  // Auth flows — work across any site that uses standard login/signup conventions.
  // Random credentials per run so signup doesn't collide with prior runs.
  generic_signup: {
    name: "Generic – sign up",
    platform: "generic",
    goal: "signup",
    description:
      "Attempt to register a new account with auto-generated test credentials. Verifies the signup form accepts input. Fails on captcha-protected sites — that's a real finding.",
    get steps() { return SIGNUP_STEPS(freshTestCreds()); },
  },
  generic_login: {
    name: "Generic – login",
    platform: "generic",
    goal: "login",
    description:
      "Navigate to the login page and submit test credentials. Will fail without a registered account — pair with a signup workflow first, or surface as a finding that authenticated flows require real credentials.",
    get steps() { return LOGIN_STEPS(freshTestCreds()); },
  },

  // Login-first checkout — used when the user has supplied real credentials.
  // Skips signup entirely (which is captcha/email-verify gated on most real
  // sites). The discovery layer swaps this in instead of register+checkout
  // when site credentials are present.
  generic_login_and_checkout: {
    name: "Generic – login + checkout",
    platform: "generic",
    goal: "login_and_checkout",
    description:
      "Log in with your saved credentials, then attempt the full add-to-cart → checkout flow. Best used when checkout requires authentication.",
    get steps() {
      const creds = freshTestCreds(); // overridden by site creds at execute time
      return [
        ...LOGIN_STEPS(creds),
        { id: "go-to-category", type: "navigate", to: { role: "category", fallback: { role: "home" } } },
        { id: "click-product", type: "click", strategy: "productCard", waitAfter: 1500 },
        { id: "select-variant", type: "click", strategy: "firstAvailableVariant", optional: true, waitAfter: 400 },
        { id: "add-to-cart", type: "click", strategy: "addToCart", waitAfter: 2500 },
        { id: "go-to-cart", type: "navigate", to: { role: "cart", urlPath: "/cart" }, waitAfter: 1500 },
        { id: "click-checkout", type: "click", strategy: "checkoutButton", waitAfter: 3000 },
        { id: "verify-on-checkout", type: "assert", expect: CHECKOUT_VERIFY },
      ];
    },
  },

  // The big one: register a fresh account, then attempt the e-com checkout flow.
  // This handles the very common "checkout requires login" wall.
  generic_register_and_checkout: {
    name: "Generic – register + checkout",
    platform: "generic",
    goal: "register_and_checkout",
    description:
      "End-to-end: create a test account, then attempt the full add-to-cart → checkout flow as a logged-in user. Fails realistically on sites with captchas, OTP, or email verification — those failures are accurate product findings.",
    get steps() {
      const creds = freshTestCreds();
      return [
        ...SIGNUP_STEPS(creds),
        // Now logged in (best case) — proceed to checkout
        { id: "go-to-category", type: "navigate", to: { role: "category", fallback: { role: "home" } } },
        { id: "click-product", type: "click", strategy: "productCard", waitAfter: 1500 },
        { id: "select-variant", type: "click", strategy: "firstAvailableVariant", optional: true, waitAfter: 400 },
        { id: "add-to-cart", type: "click", strategy: "addToCart", waitAfter: 2500 },
        { id: "go-to-cart", type: "navigate", to: { role: "cart", urlPath: "/cart" }, waitAfter: 1500 },
        { id: "click-checkout", type: "click", strategy: "checkoutButton", waitAfter: 3000 },
        { id: "verify-on-checkout", type: "assert", expect: CHECKOUT_VERIFY },
      ];
    },
  },
};

/* -------------------------- selection -------------------------- */

/**
 * Pick all templates applicable to a site profile.
 *  - Known platform → that platform's templates
 *  - Unknown/generic → generic templates (text+structural selectors)
 *  - Only run generic templates if the profile shows a cart role exists (i.e. it's actually an e-com site)
 *
 * If `siteCreds` is provided (user has supplied real email+password for the site),
 * we swap login_and_checkout in for register_and_checkout — login is far more
 * reliable than fighting captcha-protected signups on real sites.
 */
export function templatesForProfile(profile, siteCreds = null) {
  if (!profile) return [];
  const platform = profile.platform || "unknown";
  const hasRealCreds = !!(siteCreds && siteCreds.email && siteCreds.password);

  const collect = (filter) => {
    const out = [];
    for (const [id, tpl] of Object.entries(TEMPLATES)) {
      if (!filter(tpl)) continue;
      // When real creds are available, prefer login over register flows
      if (hasRealCreds && tpl.goal === "register_and_checkout") continue;
      if (hasRealCreds && tpl.goal === "signup") continue;
      // When real creds are NOT available, login templates would fail — skip them
      if (!hasRealCreds && tpl.goal === "login") continue;
      if (!hasRealCreds && tpl.goal === "login_and_checkout") continue;
      out.push({ id, ...tpl });
    }
    return out;
  };

  const result = collect((tpl) => tpl.platform === platform);

  if (result.length === 0) {
    const looksLikeEcom =
      profile.pages_by_role &&
      (profile.pages_by_role.product || profile.pages_by_role.cart || profile.pages_by_role.category);
    if (looksLikeEcom || platform === "generic") {
      return collect((tpl) => tpl.platform === "generic");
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
