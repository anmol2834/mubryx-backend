import axios from 'axios';

async function check() {
  try {
    const res = await axios.get('http://localhost:3000/api/v1/auth/me');
    console.log('Server responded with:', res.status);
  } catch (err: any) {
    console.log('Server responded with status:', err.response?.status || err.message);
  }
}

check();
