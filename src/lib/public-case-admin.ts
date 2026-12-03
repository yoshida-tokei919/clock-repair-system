import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export async function hasPublicCaseAdmin() {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return false;
  return (await prisma.admin.findUnique({ where: { email }, select: { role: true } }))?.role === "admin";
}
