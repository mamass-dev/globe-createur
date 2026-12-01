import { NextResponse } from "next/server"
import { Resend } from "resend"
import { devisSchema, escapeHtml, sanitizeForEmail, rateLimit, getClientIp, checkSpam } from "@/lib/security"

export async function POST(request: Request) {
  const resend = new Resend(process.env.RESEND_API_KEY)
  try {
    const ip = getClientIp(request)
    const { success } = rateLimit(`devis:${ip}`, { maxRequests: 5, windowMs: 3_600_000 })
    if (!success) {
      return NextResponse.json({ error: "Trop de requêtes. Réessayez plus tard." }, { status: 429 })
    }

    const body = await request.json()
    const spam = checkSpam(body, request)
    if (spam) {
      console.warn("[devis] filtré :", spam)
      return NextResponse.json({ success: true, filtered: true })
    }
    const result = devisSchema.safeParse(body)
    if (!result.success) {
      return NextResponse.json({ error: "Données invalides", details: result.error.flatten().fieldErrors }, { status: 400 })
    }

    const { name, email, phone, company, service, budget, message } = result.data
    const serviceLabel = service || "Projet (formulaire court)"

    const { error: sendError } = await resend.emails.send({
      from: "Globe Créateur <noreply@globecreateur.fr>",
      to: "contact@globecreateur.fr",
      replyTo: email,
      subject: `Demande de devis - ${escapeHtml(serviceLabel)} - ${escapeHtml(name)}`,
      html: `
        <h2>Nouvelle demande de devis</h2>
        <table style="border-collapse:collapse;width:100%;max-width:500px;">
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Nom</td><td style="padding:8px 12px;">${escapeHtml(name)}</td></tr>
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Email</td><td style="padding:8px 12px;">${escapeHtml(email)}</td></tr>
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Téléphone</td><td style="padding:8px 12px;">${phone ? `<a href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a>` : "-"}</td></tr>
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Entreprise</td><td style="padding:8px 12px;">${escapeHtml(company || "-")}</td></tr>
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Service</td><td style="padding:8px 12px;">${escapeHtml(serviceLabel)}</td></tr>
          <tr><td style="padding:8px 12px;font-weight:bold;color:#64748b;">Budget</td><td style="padding:8px 12px;">${escapeHtml(budget || "-")}</td></tr>
        </table>
        <hr style="margin:20px 0;border:none;border-top:1px solid #e2e8f0;" />
        <p><strong>Message :</strong></p>
        <p>${sanitizeForEmail(message)}</p>
      `,
    })

    if (sendError) {
      console.error("Devis form Resend error:", sendError)
      return NextResponse.json({ error: "L'envoi a échoué. Réessayez ou écrivez-nous à contact@globecreateur.fr." }, { status: 502 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Devis form error:", error)
    return NextResponse.json({ error: "Erreur serveur" }, { status: 500 })
  }
}
