"use server";

import { cookies } from "next/headers";
import { b2bSessionCookie, b2bSessionMaxAge, issueB2BCaseSession, verifyB2BCaseSession } from "@/lib/b2b-case-session";

export async function setB2BSession(password: string) {
    if (password === "2024") {
        const token = issueB2BCaseSession(process.env.NEXTAUTH_SECRET);
        if (!token) return { success: false };
        (await cookies()).set(b2bSessionCookie, token, {
            httpOnly: true,
            secure: process.env.NODE_ENV === "production",
            maxAge: b2bSessionMaxAge,
            sameSite: "lax",
            path: "/",
        });
        return { success: true };
    }
    return { success: false };
}

export async function checkB2BSession() {
    return verifyB2BCaseSession((await cookies()).get(b2bSessionCookie)?.value, process.env.NEXTAUTH_SECRET);
}
