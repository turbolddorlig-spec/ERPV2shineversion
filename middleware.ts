import { NextResponse, type NextRequest } from 'next/server';

/**
 * Зөвхөн хурдан чиглүүлэлт: cookie байхгүй бол нэвтрэх хуудас руу.
 * Жинхэнэ шалгалт (токен хүчинтэй эсэх, эрх) СЕРВЕР талд хүсэлт бүрт хийгдэнэ.
 */
// #181 /api/bank/sms — утаснаас (MacroDroid) нууц түлхүүрээр (сервис дотор шалгана)
// #233 утсанд суулгадаг апп: manifest, service worker, дүрс — браузер cookie-гүй татдаг (нууц мэдээлэлгүй)
const PUBLIC = ['/login', '/api/auth/login', '/api/health', '/api/bank/sms', '/manifest.webmanifest', '/sw.js'];
const SESSION_DAYS = 30;

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  if (PUBLIC.some((p) => pathname === p)) return NextResponse.next();
  // Барааны зураг (UUID нэртэй, нууц биш) — production-д Caddy шууд өгнө
  if (pathname.startsWith('/media/')) return NextResponse.next();
  // #177 Лого (нэвтрэх хуудас, tab-ын дүрс) — нийтэд
  if (pathname.startsWith('/brand/') || pathname.startsWith('/app-icon/')) return NextResponse.next();
  if (req.cookies.get('zs')) {
    // #233 (эзэн): утсан дээр нэвтрэлт хадгалагдана — идэвхтэй хэрэглэгчийн cookie-г өдөрт нэг удаа 30 хоног сунгана
    // (сервер тал сесс өөрөө 30 хоногоор сунгагддаг; хүчинтэй эсэхийг сервер хүсэлт бүрт шалгасаар). 30 хоног ороогүй бол дахин нэвтэрнэ.
    const res = NextResponse.next();
    if (!req.cookies.get('zr')) {
      const secure = process.env.COOKIE_SECURE !== 'false';
      res.cookies.set({ name: 'zs', value: req.cookies.get('zs')!.value, httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: SESSION_DAYS * 86_400 });
      res.cookies.set({ name: 'zr', value: '1', httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 86_400 });
    }
    return res;
  }
  if (pathname.startsWith('/api/')) {
    return NextResponse.json({ error: 'Нэвтрэх шаардлагатай', code: 'unauthorized' }, { status: 401 });
  }
  // Хэрэглэгчийн орсон хаяг (IP эсвэл домэйн) хэвээр үлдэнэ — серверийн дотоод нэр (localhost) руу биш
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? req.nextUrl.host;
  const proto = (req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol.replace(':', '')).split(',')[0]!.trim();
  return NextResponse.redirect(new URL('/login', `${proto}://${host}`), 307);
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|icon.svg|robots.txt).*)'],
};
