Part 1: One-Time Setup (For Someone New)
1. Prerequisites
Node.js v18+ (developed on Node v22)
Git
ngrok — install on Windows with:
powershell
winget install ngrok.ngrok
Close and reopen PowerShell, then authenticate once (token from https://dashboard.ngrok.com/get-started/your-authtoken):
powershell
ngrok update
ngrok config add-authtoken YOUR_NGROK_AUTHTOKEN
MongoDB Atlas free M0 cluster (create a DB user + add your IP or 0.0.0.0/0 in Network Access)
Groq API key from https://console.groq.com
Twilio account (get Account SID and Auth Token from Settings → Account settings → API keys & auth tokens)
Linphone (free SIP softphone app)
2. Clone & Install
powershell
git clone https://github.com/ASHUTOSH-A-49/voice-agent-tw.git
cd voice-agent-tw
npm install
Copy-Item .env.example .env
3. Start ngrok (Get Your Public Domain)

Open a terminal and keep it running:

powershell
ngrok http 3000

Copy only the domain (no https://), e.g.: viral-gallery-everyone.ngrok-free.dev

4. Fill In .env
env
PORT=3000
PUBLIC_WSS_URL=wss://YOUR_NGROK_DOMAIN/media
TWILIO_ACCOUNT_SID=ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
TWILIO_AUTH_TOKEN=your_auth_token
VALIDATE_TWILIO_SIGNATURE=false
MONGODB_URI=mongodb+srv://<user>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
MONGODB_DB_NAME=hostel_dispatch
GROQ_API_KEY=gsk_xxxxxxxxxxxxxxxxxxxxxxxx
GROQ_MODEL=openai/gpt-oss-120b
GROQ_REASONING_EFFORT=low
GROQ_REASONING_FORMAT=hidden
CAMPUS_TIMEZONE=Asia/Kolkata
ENABLE_SMS=false
TWILIO_SMS_FROM=
WARDEN_PHONE=
ADMIN_API_KEY=your_chosen_secret
5. Seed Sample Staff (Once)
powershell
npm run seed

(Seeds STF-ELC-01, STF-ELC-02, STF-FRN-01 as active, and STF-CLN-01 as inactive for testing the waitlist flow.)

6. Create Twilio SIP Domain + Linphone Login (One-Time REST API Setup)

Works even on Twilio's newer 1console.twilio.com UI (no phone number purchase needed). Replace the top 6 values with your own (you make up $DOMAIN, $SIP_USER, and $SIP_PASS):

powershell
# 1. Variables
$SID      = "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
$TOKEN    = "your_twilio_auth_token"
$NGROK    = "your-domain.ngrok-free.dev"        # NO https://
$DOMAIN   = "your-unique-name.sip.twilio.com"   # must be globally unique
$SIP_USER = "hosteluser"                        # any username
$SIP_PASS = "HostelPass#2027"                   # 12+ chars, upper/lower/number/symbol
$pair    = "$($SID):$($TOKEN)"
$headers = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair)) }
# 2. Create SIP Domain (with webhook + SIP Registration enabled)
$sipDomain = Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/Domains.json" `
  -Headers $headers `
  -Body @{
    DomainName      = $DOMAIN
    FriendlyName    = "Hostel Voice Agent"
    VoiceUrl        = "https://$NGROK/voice"
    VoiceMethod     = "POST"
    SipRegistration = "true"
  }
# 3. Create Credential List & add Linphone user
$credList = Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/CredentialLists.json" `
  -Headers $headers `
  -Body @{ FriendlyName = "Hostel Linphone Users" }
Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/CredentialLists/$($credList.sid)/Credentials.json" `
  -Headers $headers `
  -Body @{ Username = $SIP_USER; Password = $SIP_PASS }
# 4. Attach Credential List for BOTH Calls and Registrations (required for Linphone)
Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/Domains/$($sipDomain.sid)/Auth/Calls/CredentialListMappings.json" `
  -Headers $headers `
  -Body @{ CredentialListSid = $credList.sid }
Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/Domains/$($sipDomain.sid)/Auth/Registrations/CredentialListMappings.json" `
  -Headers $headers `
  -Body @{ CredentialListSid = $credList.sid }
Write-Host "DONE! SIP Domain SID: $($sipDomain.sid)"
7. Log In to Linphone (Once)

Add a SIP account in Linphone:

Username: your $SIP_USER
Password: your $SIP_PASS
Domain: your $DOMAIN
Transport: UDP or TLS
Part 2: Every Time You Close IDE / Terminals & Restart

Your Twilio SIP Domain, Credential List, MongoDB seed, and Linphone login are all saved permanently — you do NOT repeat Steps 5–7.

Only do these 3 things:

Terminal 1 — Start ngrok:

powershell
ngrok http 3000

Copy the new domain (without https://).

Update ngrok URL (only if it changed):

Update PUBLIC_WSS_URL=wss://NEW_NGROK_DOMAIN/media in .env
Update Twilio's webhook via PowerShell:
powershell
$SID   = "ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
$TOKEN = "your_twilio_auth_token"
$NGROK = "NEW_NGROK_DOMAIN"   # NO https://
$pair    = "$($SID):$($TOKEN)"
$headers = @{ Authorization = "Basic " + [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes($pair)) }
$sipSid  = (Invoke-RestMethod -Method Get -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/Domains.json" -Headers $headers).domains[0].sid
Invoke-RestMethod -Method Post `
  -Uri "https://api.twilio.com/2010-04-01/Accounts/$SID/SIP/Domains/$sipSid.json" `
  -Headers $headers `
  -Body @{ VoiceUrl = "https://$NGROK/voice"; VoiceMethod = "POST" }

Terminal 2 — Start the server & call:

powershell
npm run dev

Then in Linphone, dial:

text
sip:agent@YOUR_DOMAIN