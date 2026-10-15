const http = require('http');

function request(method, path, data, token) {
  return new Promise((resolve, reject) => {
    const postData = data ? JSON.stringify(data) : null;
    const headers = {};
    if (postData) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(postData);
    }
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: 3000,
        path: path,
        method: method,
        headers: headers,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(body) });
          } catch {
            resolve({ status: res.statusCode, body });
          }
        });
      },
    );

    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

async function run() {
  console.log('\n==========================================================');
  console.log('🧪 LIVE PRODUCTION SERVER API VERIFICATION');
  console.log('==========================================================\n');

  // 1. sendOtp
  console.log('1. POST /api/v1/auth/send-otp (phone: 3333333333)');
  const res1 = await request('POST', '/api/v1/auth/send-otp', {
    phone: '3333333333',
  });
  console.log('   Status:', res1.status);
  console.log('   Body:', JSON.stringify(res1.body));

  // 2. verifyOtp correct
  console.log('\n2. POST /api/v1/auth/verify-otp (phone: 3333333333, code: 123456)');
  const res2 = await request('POST', '/api/v1/auth/verify-otp', {
    phone: '3333333333',
    code: '123456',
  });
  console.log('   Status:', res2.status);
  const authData = res2.body.data || res2.body;
  const token = authData.accessToken;
  console.log('   Has Access Token:', !!token);
  console.log('   User ID:', authData.user?.id);
  console.log('   Name:', authData.user?.fullName);
  console.log('   Roles:', authData.user?.roles);
  console.log('   isNewUser:', authData.isNewUser);

  // 3. verifyOtp wrong OTP
  console.log('\n3. POST /api/v1/auth/verify-otp (phone: 3333333333, code: 000000)');
  const res3 = await request('POST', '/api/v1/auth/verify-otp', {
    phone: '3333333333',
    code: '000000',
  });
  console.log('   Status (Expect 400):', res3.status);
  console.log('   Body:', JSON.stringify(res3.body));

  // 4. verifyOtp arbitrary phone
  console.log('\n4. POST /api/v1/auth/verify-otp (arbitrary phone: 9876543210, code: 123456)');
  const res4 = await request('POST', '/api/v1/auth/verify-otp', {
    phone: '9876543210',
    code: '123456',
  });
  console.log('   Status (Expect Error):', res4.status);
  console.log('   Body:', JSON.stringify(res4.body));

  // 5. GET /users/me
  console.log('\n5. GET /api/v1/users/me (with Customer JWT)');
  const res5 = await request('GET', '/api/v1/users/me', null, token);
  console.log('   Status:', res5.status);
  console.log('   Profile:', JSON.stringify(res5.body));

  // 6. GET /customer/addresses
  console.log('\n6. GET /api/v1/customer/addresses');
  const res6 = await request('GET', '/api/v1/customer/addresses', null, token);
  console.log('   Status:', res6.status);
  const addrs = res6.body.data || res6.body;
  console.log('   Addresses count:', Array.isArray(addrs) ? addrs.length : 0);

  // 7. GET /customer/addresses/default
  console.log('\n7. GET /api/v1/customer/addresses/default');
  const res7 = await request('GET', '/api/v1/customer/addresses/default', null, token);
  console.log('   Status:', res7.status);
  const defAddr = res7.body.data || res7.body;
  console.log('   Default Address:', defAddr?.completeAddress, `(${defAddr?.city})`);

  // 8. GET /catalog/home
  console.log('\n8. GET /api/v1/catalog/home');
  const res8 = await request('GET', '/api/v1/catalog/home', null, token);
  console.log('   Status:', res8.status);
  const catData = res8.body.data || res8.body;
  console.log('   Categories count:', catData?.categories?.length || 0);

  // 9. GET /bookings
  console.log('\n9. GET /api/v1/bookings');
  const res9 = await request('GET', '/api/v1/bookings', null, token);
  console.log('   Status:', res9.status);
  const bookingsData = res9.body.data || res9.body;
  console.log('   Bookings:', JSON.stringify(bookingsData));

  // 10. GET /cart
  console.log('\n10. GET /api/v1/cart');
  const res10 = await request('GET', '/api/v1/cart', null, token);
  console.log('   Status:', res10.status);
  const cartData = res10.body.data || res10.body;
  console.log('   Cart:', JSON.stringify(cartData));

  // 11. GET /admin/technicians (Expect 403 Forbidden)
  console.log('\n11. GET /api/v1/admin/technicians (RBAC Verification - Expect 403)');
  const res11 = await request('GET', '/api/v1/admin/technicians', null, token);
  console.log('   Status (Expect 403):', res11.status);
  console.log('   Body:', JSON.stringify(res11.body));

  console.log('\n==========================================================');
  console.log('✅ LIVE PRODUCTION VERIFICATION COMPLETE!');
  console.log('==========================================================\n');
}

run().catch(console.error);
