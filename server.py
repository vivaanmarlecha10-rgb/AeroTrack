import http.server
import socketserver
import urllib.request
import urllib.parse
import urllib.error
import json
import ssl
import os

PORT = int(os.environ.get("PORT", 8001))

# API Keys - Kept secure on the backend
SERPAPI_KEY = "8d0cdd5185f30b81f97839690e090a546d0bc7485ad8a599a964830e069d0686"
GEMINI_KEY = "AQ.Ab8RN6IxFrX9uTLo754FUdRMu_a4mf9zUeHfbLw_ve_R3aUDuw"
GEMINI_MODEL = "gemini-3.1-flash-lite"

# Disable SSL verification issues on some Windows python installations
ssl_context = ssl.create_default_context()
ssl_context.check_hostname = False
ssl_context.verify_mode = ssl.CERT_NONE

class ProxyHTTPRequestHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(200)
        self.end_headers()

    def do_GET(self):
        # SerpApi Proxy
        if self.path.startswith('/api/flights'):
            parsed_path = urllib.parse.urlparse(self.path)
            query_params = urllib.parse.parse_qs(parsed_path.query)
            
            # Construct SerpApi URL
            serp_url = "https://serpapi.com/search.json?"
            params = {
                "engine": "google_flights",
                "api_key": SERPAPI_KEY
            }
            # Add all frontend parameters
            for key, values in query_params.items():
                params[key] = values[0]
                
            encoded_params = urllib.parse.urlencode(params)
            target_url = serp_url + encoded_params
            
            try:
                req = urllib.request.Request(target_url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, context=ssl_context) as response:
                    data = response.read()
                    
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(data)
            except urllib.error.URLError as e:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                error_msg = json.dumps({"error": str(e)})
                self.wfile.write(error_msg.encode())
            return
            
        # SerpApi Autocomplete Proxy
        if self.path.startswith('/api/autocomplete'):
            parsed_path = urllib.parse.urlparse(self.path)
            query_params = urllib.parse.parse_qs(parsed_path.query)
            
            serp_url = "https://serpapi.com/search.json?"
            params = {
                "engine": "google_flights_autocomplete",
                "api_key": SERPAPI_KEY
            }
            if 'q' in query_params:
                params['q'] = query_params['q'][0]
                
            encoded_params = urllib.parse.urlencode(params)
            target_url = serp_url + encoded_params
            
            try:
                req = urllib.request.Request(target_url, headers={'User-Agent': 'Mozilla/5.0'})
                with urllib.request.urlopen(req, context=ssl_context) as response:
                    data = response.read()
                    
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(data)
            except urllib.error.URLError as e:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                error_msg = json.dumps({"error": str(e)})
                self.wfile.write(error_msg.encode())
            return
            
        # Fallback to serving static files (index.html, styles.css, app.js)
        return super().do_GET()

    def do_POST(self):
        # Gemini API Proxy
        if self.path == '/api/gemini':
            content_length = int(self.headers['Content-Length'])
            post_data = self.rfile.read(content_length)
            
            gemini_url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent?key={GEMINI_KEY}"
            
            try:
                req = urllib.request.Request(gemini_url, data=post_data, headers={'Content-Type': 'application/json'})
                with urllib.request.urlopen(req, context=ssl_context) as response:
                    data = response.read()
                    
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(data)
            except urllib.error.HTTPError as e:
                error_data = e.read()
                self.send_response(e.code)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(error_data)
            except Exception as e:
                self.send_response(500)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps({"error": str(e)}).encode())
            return

class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True

with ReusableTCPServer(("", PORT), ProxyHTTPRequestHandler) as httpd:
    print(f"Backend Server running securely at http://localhost:{PORT}")
    print("Serving UI and proxying API requests...")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down server.")
        httpd.server_close()
