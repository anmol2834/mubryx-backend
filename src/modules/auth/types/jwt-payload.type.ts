export interface JwtPayload {
  sub: string; // userId
  role: string; // UserRole
  roles?: string[]; // Array of UserRole
  sessionId: string;
  iat?: number;
  exp?: number;
}
