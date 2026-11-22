// Switch for player accounts (sign up / sign in with the online database).
// While this is false the game goes straight from the intro into the world: no sign-up screen and no
// database calls. Everything about the player is kept on the device (the Haven lanterns, for example).
// Set it to true to bring the sign-up screen and the online database back exactly as they were.
export const ACCOUNTS_ENABLED = false;

/** The name used for the player while there are no accounts. */
export const GUEST_NAME = "Wanderer";
