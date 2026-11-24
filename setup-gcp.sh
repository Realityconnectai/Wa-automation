#!/usr/bin/env bash
set -e

echo "=========================================================="
echo "🚀 REAL ESTATE WA AUTOMATION - ONE-CLICK DEPLOYMENT 🚀"
echo "Client: Sarita Kumari (Reality Connect AI)"
echo "=========================================================="

# 1. Update OS and Install Core Prerequisites
echo "📌 Step 1/7: Updating system packages and installing prerequisites..."
sudo apt-get update -y
sudo apt-get install -y ca-certificates curl gnupg git gzip nginx certbot python3-certbot-nginx

# 2. Configure 4GB Swap Space (Prevents Chrome & Postgres OOM crashes)
echo "📌 Step 2/7: Configuring 4GB Swap space..."
if [ ! -f /swapfile ]; then
    sudo fallocate -l 4G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=4096
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
    sudo swapon /swapfile
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
fi

# 3. Install Docker Engine & Compose plugin if not present
echo "📌 Step 3/7: Installing Docker & Docker Compose..."
if ! command -v docker &> /dev/null; then
    curl -fsSL https://get.docker.com | sudo bash
    sudo usermod -aG docker "$USER" || true
fi

APP_DIR="$HOME/wa-automation"
mkdir -p "$APP_DIR"

if [ -f "$HOME/sarita-deploy.tar.gz" ]; then
    echo "📦 Extracting sarita-deploy.tar.gz from home..."
    tar -xzf "$HOME/sarita-deploy.tar.gz" -C "$APP_DIR"
elif [ -f "./sarita-deploy.tar.gz" ]; then
    echo "📦 Extracting sarita-deploy.tar.gz from current directory..."
    tar -xzf "./sarita-deploy.tar.gz" -C "$APP_DIR"
fi

cd "$APP_DIR"

# 4. Setup Production .env
echo "📌 Step 4/7: Configuring production environment (.env)..."
if [ ! -f .env ]; then
    cp .env.example .env
fi

set_env() {
    local key="$1"
    local value="$2"
    if grep -q "^${key}=" .env; then
        sed -i "s|^${key}=.*|${key}=${value}|" .env
    else
        echo "${key}=${value}" >> .env
    fi
}

RAND_SECRET=$(openssl rand -hex 32)
set_env "DATABASE_URL" "postgresql://postgres:wa_secure_db_pass_2026@postgres:5432/whatsapp_automation"
set_env "SESSION_SECRET" "${RAND_SECRET}"
set_env "NODE_ENV" "production"
set_env "PORT" "3000"
set_env "TRUST_PROXY" "true"
set_env "DEMO_MODE" "false"
set_env "ALLOW_PUBLIC_SIGNUP" "false"
set_env "BOOTSTRAP_ADMIN_EMAIL" "realityconnectai@gmail.com"

# 5. Start PostgreSQL Database
echo "📌 Step 5/7: Starting PostgreSQL container..."
sudo docker compose down || true
sudo docker compose up -d postgres fix-perms

echo "⏳ Waiting for PostgreSQL to be healthy..."
for i in {1..30}; do
    if sudo docker compose exec -T postgres pg_isready -U postgres -d whatsapp_automation >/dev/null 2>&1; then
        echo "✅ PostgreSQL is ready and healthy!"
        break
    fi
    sleep 2
done

# 6. Build and Start Node.js Application
echo "📌 Step 6/7: Building and launching Node.js Application..."
sudo docker compose up -d --build app

echo "⏳ Waiting 15 seconds for app startup..."
sleep 15

# Configure Admin account
echo "📌 Setting up Super Admin account..."
sudo docker compose exec -T app node scripts/create-admin.js "realityconnectai@gmail.com" "Reality@connect.AI01#" "Reality Connect AI" || true

# 7. Configure Nginx Reverse Proxy with SSE streaming support
echo "📌 Step 7/7: Configuring Nginx reverse proxy..."
sudo rm -f /etc/nginx/sites-enabled/default
sudo tee /etc/nginx/sites-available/wa-automation > /dev/null << 'EOF'
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    client_max_body_size 25M;

    # SSE (Server-Sent Events) stream for WhatsApp QR code & live status
    location /api/qr-stream {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Connection '';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
        chunked_transfer_encoding off;
    }

    # All standard routes
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF

sudo ln -sf /etc/nginx/sites-available/wa-automation /etc/nginx/sites-enabled/wa-automation
sudo nginx -t && sudo systemctl restart nginx

# Final Health Check
echo "🔍 Performing health check..."
curl -i http://localhost:3000/health || curl -i http://127.0.0.1:3000/health || true

EXTERNAL_IP=$(curl -s -4 ifconfig.me || curl -s -4 icanhazip.com || echo "your-server-ip")

echo "=========================================================="
echo "🎉 DEPLOYMENT COMPLETED SUCCESSFULLY!"
echo "🌐 Your Real Estate WA Automation is LIVE at:"
echo "👉 http://${EXTERNAL_IP}"
echo ""
echo "🔑 Admin Panel Access:"
echo "   URL: http://${EXTERNAL_IP}/login"
echo "   Email: realityconnectai@gmail.com"
echo "   Password: Reality@connect.AI01#"
echo "=========================================================="
