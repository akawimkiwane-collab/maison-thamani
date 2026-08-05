import { defineMiddleware } from 'astro:middleware';

export const onRequest = defineMiddleware(async (context, next) => {
  const { pathname } = context.url;
  const isAdminRoute = pathname === '/admin' || pathname.startsWith('/admin/');
  const isLoginRoute = pathname === '/admin/login' || pathname === '/admin/login/';

  if (isAdminRoute && !isLoginRoute) {
    const session = context.cookies.get('admin_session')?.value;

    if (session !== 'true') {
      return context.redirect('/admin/login');
    }
  }

  return next();
});
