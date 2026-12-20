export class DriveNotConnected extends Error {}   // thrown when the user has not connected Drive, or access was revoked
/** `fresh: true` asks for a newly issued token, because the one held was just rejected. */
export interface DriveTokenProvider { accessToken(userId: string, options?: { fresh?: boolean }): Promise<string> }
