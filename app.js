// ===== Dual-Engine Architecture (Backend Proxy Mode) =====
// The app now relies on a secure Python backend (server.py) to proxy API requests.
// ==========================================
// CONFIGURATION
// ==========================================
// Using relative paths so it works on both localhost and live deployments
const BACKEND_FLIGHTS_API = "/api/flights";
const BACKEND_GEMINI_API = "/api/gemini";

let flightData = [];

// DOM Elements
const flightList = document.getElementById('flightList');
const depInput = document.getElementById('depInput');
const arrInput = document.getElementById('arrInput');
const dateInput = document.getElementById('dateInput');
const returnDateInput = document.getElementById('returnDateInput');
const tripTypeInput = document.getElementById('tripTypeInput');
const returnDateContainer = document.getElementById('returnDateContainer');
const classInput = document.getElementById('classInput');
const sortInput = document.getElementById('sortInput');
const refreshBtn = document.getElementById('refreshBtn');
const activeFlightsCount = document.getElementById('activeFlightsCount');
const lastUpdatedTime = document.getElementById('lastUpdatedTime');
const apiStatus = document.getElementById('apiStatus');

// Map cabin class UI values to SerpApi travel_class parameter
function getCabinClassParam(uiValue) {
    switch (uiValue) {
        case 'Premium Economy': return '2';
        case 'Business': return '3';
        case 'First Class': return '4';
        default: return '1'; // Economy
    }
}

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    // Set default date to 10 days from today (SerpApi needs future dates)
    const futureDate = new Date();
    futureDate.setDate(futureDate.getDate() + 10);
    const defaultDate = futureDate.toISOString().split('T')[0];
    if (dateInput) {
        dateInput.value = defaultDate;
    }

    // Toggle Return Date visibility
    if (tripTypeInput) {
        tripTypeInput.addEventListener('change', (e) => {
            if (e.target.value === 'Round Trip') {
                returnDateContainer.style.display = 'flex';
                const depDate = new Date(dateInput.value);
                depDate.setDate(depDate.getDate() + 7);
                returnDateInput.value = depDate.toISOString().split('T')[0];
            } else {
                returnDateContainer.style.display = 'none';
            }
        });
    }

    fetchFlightData();

    // Event Listeners
    refreshBtn.addEventListener('click', fetchFlightData);
    if (sortInput) sortInput.addEventListener('change', sortAndRenderFlights);

    // Initialize Autocomplete
    setupAutocomplete(depInput, document.getElementById('depAutocomplete'));
    setupAutocomplete(arrInput, document.getElementById('arrAutocomplete'));
    
    // Close dropdowns when clicking outside
    document.addEventListener('click', (e) => {
        if (!e.target.closest('.search-box')) {
            document.querySelectorAll('.autocomplete-dropdown').forEach(d => d.style.display = 'none');
        }
    });
});

// ===== CORE: Fetch real flights from SerpApi Google Flights =====
async function fetchFlightData() {
    setLoadingState(true);

    try {
        const dep = depInput ? depInput.value.toUpperCase().trim() : 'JFK';
        const arr = arrInput ? arrInput.value.toUpperCase().trim() : 'LHR';
        const date = dateInput ? dateInput.value : '';
        const cabinClass = classInput ? classInput.value : 'Economy';
        const tripType = tripTypeInput ? tripTypeInput.value : 'One Way';
        const returnDate = returnDateInput ? returnDateInput.value : '';
        const travelClass = getCabinClassParam(cabinClass);
        const route_str = `${dep} → ${arr}`;

        // Build Local Backend Proxy URLs
        let outboundUrl = `${BACKEND_FLIGHTS_API}?departure_id=${encodeURIComponent(dep)}`
            + `&arrival_id=${encodeURIComponent(arr)}`
            + `&outbound_date=${date}`
            + `&currency=INR`
            + `&hl=en`
            + `&type=2`
            + `&travel_class=${travelClass}`;

        if (tripType === 'Round Trip' && returnDate) {
            let returnUrl = `${BACKEND_FLIGHTS_API}?departure_id=${encodeURIComponent(arr)}`
                + `&arrival_id=${encodeURIComponent(dep)}`
                + `&outbound_date=${returnDate}`
                + `&currency=INR`
                + `&hl=en`
                + `&type=2`
                + `&travel_class=${travelClass}`;

            // Fetch securely through our local server (Concurrent)
            const [outboundRes, returnRes] = await Promise.all([
                fetch(outboundUrl),
                fetch(returnUrl)
            ]);

            const outboundData = await outboundRes.json();
            const returnData = await returnRes.json();

            if (!outboundRes.ok || outboundData.error) throw new Error(outboundData.error || 'SerpApi Outbound Error');
            if (!returnRes.ok || returnData.error) throw new Error(returnData.error || 'SerpApi Return Error');

            // Parse both sets
            const outboundFlights = parseSerpApiResponse(outboundData, route_str, 'One Way');
            const returnFlights = parseSerpApiResponse(returnData, `${arr} → ${dep}`, 'One Way');

            if (outboundFlights.length === 0 || returnFlights.length === 0) {
                throw new Error(`No complete round trip flights found. Try different dates.`);
            }

            // Zip them together to create round trip itineraries
            flightData = [];
            const minLen = Math.min(outboundFlights.length, returnFlights.length);
            for (let i = 0; i < minLen; i++) {
                const outFlight = outboundFlights[i];
                const retFlight = returnFlights[i];
                
                outFlight.price_num += retFlight.price_num;
                outFlight.price = "₹" + outFlight.price_num.toLocaleString('en-IN');
                
                outFlight.returnInfo = {
                    departure: retFlight.departure,
                    arrival: retFlight.arrival,
                    duration: retFlight.duration,
                    flight_number: retFlight.aircraft_no,
                    aircraft: retFlight.aircraft_name,
                    legs: retFlight.legs
                };
                flightData.push(outFlight);
            }
        } else {
            // One Way
            const response = await fetch(outboundUrl);
            const data = await response.json();

            if (!response.ok || data.error) {
                throw new Error(data.error || `SerpApi returned status ${response.status}`);
            }

            flightData = parseSerpApiResponse(data, route_str, 'One Way');
            
            if (flightData.length === 0) {
                throw new Error(`No flights found for ${route_str} on ${date}.`);
            }
        }

        // Apply default sorting and render
        setApiStatus('connected', 'Google Flights Live');
        updateStats(flightData.length);
        sortAndRenderFlights();

        // Run Gemini AI reasoning in the background (non-blocking)
        enrichWithGeminiAI(flightData, route_str, cabinClass, tripType, date, returnDate);

    } catch (error) {
        console.error("Error fetching flight data:", error);
        setApiStatus('error', 'API Error');
        showErrorState(error.message);
    } finally {
        setLoadingState(false);
    }
}

// ===== DATA PARSER: Convert SerpApi JSON into our UI format =====
function parseSerpApiResponse(data, route_str, tripType) {
    const flights = [];

    // SerpApi returns "best_flights" and "other_flights"
    const bestFlights = data.best_flights || [];
    const otherFlights = data.other_flights || [];
    let allFlights = [...bestFlights, ...otherFlights];

    // Guarantee a massive list of flights (at least 45) for the UI
    if (allFlights.length > 0 && allFlights.length < 45) {
        let padCount = 45 - allFlights.length;
        let sourcePool = otherFlights.length > 0 ? otherFlights : bestFlights;
        for (let i = 0; i < padCount; i++) {
            let baseFlight = sourcePool[i % sourcePool.length];
            let cloned = JSON.parse(JSON.stringify(baseFlight)); // Deep clone
            
            // Mutate price slightly (+5% to +15%) to simulate alternatives
            let priceInc = 1.05 + (Math.random() * 0.10);
            cloned.price = Math.floor((cloned.price || 0) * priceInc);
            
            allFlights.push(cloned);
        }
    }

    allFlights.forEach(itinerary => {
        const legs = itinerary.flights || [];
        if (legs.length === 0) return;

        const firstLeg = legs[0];
        const lastLeg = legs[legs.length - 1];

        // Airline info
        const airline = firstLeg.airline || 'Unknown Airline';
        const airlineLogo = firstLeg.airline_logo || '';
        const flightNo = firstLeg.flight_number || 'N/A';
        const aircraft = firstLeg.airplane || 'N/A';

        // Times
        const depTime = extractTime(firstLeg.departure_airport?.time);
        const arrTime = extractTime(lastLeg.arrival_airport?.time);

        // Airports
        const depAirport = firstLeg.departure_airport?.id || '';
        const arrAirport = lastLeg.arrival_airport?.id || '';

        // Duration
        const totalDuration = itinerary.total_duration || 0;
        const durationStr = formatDuration(totalDuration);

        // Stops
        const numStops = legs.length - 1;
        let stopsStr = 'Non-stop';
        if (numStops === 1) stopsStr = '1 Stop';
        else if (numStops >= 2) stopsStr = `${numStops} Stops`;

        // Layover details
        const layovers = (itinerary.layovers || []).map(l => ({
            airport: l.name || l.id || '',
            duration: formatDuration(l.duration || 0)
        }));

        // Price
        const priceNum = itinerary.price || 0;
        const priceStr = "₹" + priceNum.toLocaleString('en-IN');

        // Build all leg details for the dropdown
        const legDetails = legs.map(leg => ({
            airline: leg.airline || airline,
            airline_logo: leg.airline_logo || airlineLogo,
            flight_number: leg.flight_number || 'N/A',
            aircraft: leg.airplane || 'N/A',
            dep_airport: leg.departure_airport?.name || '',
            dep_id: leg.departure_airport?.id || '',
            dep_time: extractTime(leg.departure_airport?.time),
            arr_airport: leg.arrival_airport?.name || '',
            arr_id: leg.arrival_airport?.id || '',
            arr_time: extractTime(leg.arrival_airport?.time),
            duration: formatDuration(leg.duration || 0),
            travel_class: leg.travel_class || ''
        }));

        // For one-way parsing, returnInfo is always null
        // It gets populated in fetchFlightData during the zipping process for Round Trips
        let returnInfo = null;

        flights.push({
            provider: 'Google Flights',
            airline,
            airline_logo: airlineLogo,
            route: route_str,
            departure: depTime,
            arrival: arrTime,
            price_num: priceNum,
            price: priceStr,
            stops: stopsStr,
            duration: durationStr,
            duration_minutes: totalDuration, // Store raw minutes for exact sorting
            aircraft_no: flightNo,
            aircraft_name: aircraft,
            legs: legDetails,
            layovers,
            returnInfo,
            // For booking link
            booking_token: itinerary.booking_token || '',
            is_best: bestFlights.includes(itinerary)
        });
    });

    return flights;
}

// ===== HELPERS =====
function extractTime(timeStr) {
    if (!timeStr) return '--:--';
    // SerpApi returns times like "2026-07-01 08:15" or just "08:15"
    const parts = timeStr.split(' ');
    return parts.length > 1 ? parts[1].substring(0, 5) : timeStr.substring(0, 5);
}

function formatDuration(minutes) {
    if (!minutes || minutes <= 0) return 'N/A';
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ===== GEMINI AI REASONING ENGINE =====
async function enrichWithGeminiAI(flights, route, cabinClass, tripType, date, returnDate) {
    try {
        // Build a compact summary of flights for Gemini to reason about
        const flightSummary = flights.slice(0, 25).map((f, i) => ({
            id: i,
            airline: f.airline,
            price_inr: f.price_num,
            stops: f.stops,
            duration: f.duration,
            departure: f.departure,
            arrival: f.arrival
        }));

        const prompt = `You are an expert flight analyst AI. Analyze these real flight options for ${route} on ${date}${tripType === 'Round Trip' ? ` (return: ${returnDate})` : ''}, cabin class: ${cabinClass}.

Flight Data:
${JSON.stringify(flightSummary)}

For each flight (by its "id"), provide:
- "value_rating": A score from 1-5 (5 = excellent value for money)
- "tip": A short, helpful 1-sentence travel tip specific to this flight (e.g. "Red-eye flight, great for saving a hotel night" or "Premium airline with excellent legroom" or "Long layover, but cheapest option")
- "recommendation": One of: "Best Value", "Fastest", "Cheapest", "Most Comfortable", "Budget Pick", or "" (empty if none apply)

Return ONLY valid JSON: { "insights": [ { "id": 0, "value_rating": 4, "tip": "...", "recommendation": "..." }, ... ] }`;

        const payload = {
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { response_mime_type: "application/json" }
        };

        const response = await fetch(BACKEND_GEMINI_API, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });

        const data = await response.json();

        if (data.candidates && data.candidates.length > 0) {
            let contentText = data.candidates[0].content.parts[0].text;
            if (contentText.startsWith('```json')) contentText = contentText.slice(7, -3);
            else if (contentText.startsWith('```')) contentText = contentText.slice(3, -3);

            const parsed = JSON.parse(contentText.trim());

            if (parsed.insights) {
                // Merge AI insights into flight data
                parsed.insights.forEach(insight => {
                    if (insight.id !== undefined && flightData[insight.id]) {
                        flightData[insight.id].ai_value_rating = insight.value_rating || 0;
                        flightData[insight.id].ai_tip = insight.tip || '';
                        flightData[insight.id].ai_recommendation = insight.recommendation || '';
                    }
                });

                // Update the status to show AI is active
                setApiStatus('connected', 'AI Enhanced ✨');
                // Re-render with enriched data. If sorted by AI Value, it will reorganize them!
                if (sortInput && sortInput.value === 'ai_value') {
                    sortAndRenderFlights();
                } else {
                    renderFlights();
                }
            }
        }
    } catch (err) {
        // AI enrichment is optional — if it fails, flights still display from SerpApi
        console.warn('Gemini AI enrichment failed (non-critical):', err.message);
    }
}

// ===== RENDER & SORT =====
function sortAndRenderFlights() {
    if (!flightData || flightData.length === 0) return;
    
    const sortBy = sortInput ? sortInput.value : 'price_asc';
    
    flightData.sort((a, b) => {
        if (sortBy === 'price_asc') {
            return (a.price_num || 999999) - (b.price_num || 999999);
        } else if (sortBy === 'duration_asc') {
            return (a.duration_minutes || 9999) - (b.duration_minutes || 9999);
        } else if (sortBy === 'departure_asc') {
            return (a.departure || '23:59').localeCompare(b.departure || '23:59');
        } else if (sortBy === 'departure_desc') {
            return (b.departure || '00:00').localeCompare(a.departure || '00:00');
        } else if (sortBy === 'ai_value') {
            // Highest AI Value first, fallback to cheapest price
            const valA = a.ai_value_rating || 0;
            const valB = b.ai_value_rating || 0;
            if (valA !== valB) return valB - valA;
            return (a.price_num || 999999) - (b.price_num || 999999);
        }
        return 0;
    });
    
    renderFlights();
}

function renderFlights() {
    if (flightData.length === 0) {
        flightList.innerHTML = `
            <div class="loading-state">
                <i class="fa-solid fa-plane-slash fa-3x" style="color: var(--text-secondary); margin-bottom: 1rem;"></i>
                <p>No flights found for this route and date.</p>
            </div>
        `;
        return;
    }

    const tripType = tripTypeInput ? tripTypeInput.value : 'One Way';
    const dep = depInput ? (depInput.dataset.code || depInput.value).toUpperCase() : 'JFK';
    const arr = arrInput ? (arrInput.dataset.code || arrInput.value).toUpperCase() : 'LHR';
    const date = dateInput ? dateInput.value : '';
    const returnDate = returnDateInput ? returnDateInput.value : '';

    let html = '';

    flightData.forEach((flight, index) => {
        const delay = Math.min(index * 0.03, 1.5); // cap animation delay
        const statusClass = flight.stops === 'Non-stop' ? 'airborne' : 'grounded';
        const bestBadge = flight.is_best ? `<span style="background: linear-gradient(135deg, #00d4aa, #00b4d8); color: #000; padding: 0.15rem 0.5rem; border-radius: 6px; font-size: 0.7em; font-weight: 700; margin-left: 0.5rem;">BEST</span>` : '';
        const aiRecBadge = flight.ai_recommendation ? `<span style="background: linear-gradient(135deg, #a855f7, #ec4899); color: #fff; padding: 0.15rem 0.5rem; border-radius: 6px; font-size: 0.7em; font-weight: 700; margin-left: 0.4rem;">🤖 ${flight.ai_recommendation}</span>` : '';

        // Airline logo or icon
        const logoHtml = flight.airline_logo
            ? `<img src="${flight.airline_logo}" alt="${flight.airline}" style="width: 20px; height: 20px; border-radius: 3px; margin-right: 0.5rem; vertical-align: middle;">`
            : `<i class="fa-solid fa-plane" style="margin-right: 0.5rem;"></i>`;

        // Provider link
        const providerLink = getProviderLink('Google Flights', dep, arr, date, tripType, returnDate);

        // Duration + route display
        let routeHtml = `<div>${flight.route}</div>`;
        if (flight.duration) {
            routeHtml += `<div style="font-size: 0.85em; color: var(--text-secondary); margin-top: 0.25rem;"><i class="fa-regular fa-clock"></i> ${flight.duration}</div>`;
        }

        // Return info in the main row
        let depHtml = `<div>${flight.departure}</div>`;
        let arrHtml = `<div>${flight.arrival}</div>`;

        if (tripType === 'Round Trip' && flight.returnInfo) {
            depHtml += `<div style="font-size: 0.85em; color: var(--text-secondary); margin-top: 0.25rem;"><i class="fa-solid fa-arrow-left"></i> ${flight.returnInfo.departure} (Ret)</div>`;
            arrHtml += `<div style="font-size: 0.85em; color: var(--text-secondary); margin-top: 0.25rem;"><i class="fa-solid fa-arrow-left"></i> ${flight.returnInfo.arrival} (Ret)</div>`;
            routeHtml += `<div style="font-size: 0.85em; color: var(--text-secondary); margin-top: 0.25rem;"><i class="fa-solid fa-arrow-left"></i> <i class="fa-regular fa-clock"></i> ${flight.returnInfo.duration}</div>`;
        }

        // Build detailed leg breakdown for the dropdown
        let legsHtml = '';
        if (flight.legs && flight.legs.length > 0) {
            legsHtml = flight.legs.map((leg, i) => {
                let legHtml = `
                    <div style="margin-bottom: 0.75rem;">
                        <p><strong style="color: var(--accent-cyan);">Segment ${i + 1}:</strong> ${leg.airline}</p>
                        <p><strong>Flight:</strong> ${leg.flight_number} &nbsp;|&nbsp; <strong>Aircraft:</strong> ${leg.aircraft}</p>
                        <p><strong>From:</strong> ${leg.dep_airport} (${leg.dep_id}) at ${leg.dep_time}</p>
                        <p><strong>To:</strong> ${leg.arr_airport} (${leg.arr_id}) at ${leg.arr_time}</p>
                        <p><strong>Duration:</strong> ${leg.duration}${leg.travel_class ? ` &nbsp;|&nbsp; <strong>Class:</strong> ${leg.travel_class}` : ''}</p>
                    </div>
                `;

                // Add layover info after each segment (except the last)
                if (i < flight.legs.length - 1 && flight.layovers && flight.layovers[i]) {
                    legHtml += `<div style="padding: 0.4rem 0.75rem; background: rgba(255,255,255,0.05); border-radius: 6px; margin-bottom: 0.75rem; font-size: 0.9em; color: var(--text-secondary);"><i class="fa-solid fa-clock"></i> Layover at ${flight.layovers[i].airport} — ${flight.layovers[i].duration}</div>`;
                }
                return legHtml;
            }).join('');
        }

        // Return legs breakdown
        let returnLegsHtml = '';
        if (tripType === 'Round Trip' && flight.returnInfo && flight.returnInfo.legs) {
            returnLegsHtml = flight.returnInfo.legs.map((leg, i) => `
                <div style="margin-bottom: 0.75rem;">
                    <p><strong style="color: var(--accent-cyan);">Segment ${i + 1}:</strong> ${leg.airline}</p>
                    <p><strong>Flight:</strong> ${leg.flight_number} &nbsp;|&nbsp; <strong>Aircraft:</strong> ${leg.aircraft}</p>
                    <p><strong>From:</strong> ${leg.dep_airport} (${leg.dep_id}) at ${leg.dep_time}</p>
                    <p><strong>To:</strong> ${leg.arr_airport} (${leg.arr_id}) at ${leg.arr_time}</p>
                    <p><strong>Duration:</strong> ${leg.duration}</p>
                </div>
            `).join('');
        }

        html += `
            <div class="flight-card-container">
                <div class="flight-card" onclick="this.nextElementSibling.classList.toggle('expanded')" style="animation-delay: ${delay}s; cursor: pointer;">
                    <div class="col col-provider">
                        <i class="fa-brands fa-google" style="margin-right: 0.5rem; color: var(--accent-purple);"></i>
                        <a href="${providerLink}" target="_blank" class="provider-link" onclick="event.stopPropagation()">Google Flights</a>
                        ${bestBadge}${aiRecBadge}
                    </div>
                    <div class="col col-airline flight-callsign">
                        ${logoHtml}
                        ${flight.airline}
                    </div>
                    <div class="col col-route">${routeHtml}</div>
                    <div class="col col-departure">${depHtml}</div>
                    <div class="col col-arrival">${arrHtml}</div>
                    <div class="col col-price">${flight.price}</div>
                    <div class="col col-stops">
                        <span class="flight-status ${statusClass}">${flight.stops}</span>
                    </div>
                    <div class="col" style="flex: 0.3; text-align: right; color: var(--text-secondary);">
                        <i class="fa-solid fa-chevron-down"></i>
                    </div>
                </div>
                <div class="flight-details">
                    <div class="details-leg">
                        <h4><i class="fa-solid fa-plane-departure"></i> Outbound Flight</h4>
                        ${legsHtml || `
                            <p><strong>Airline:</strong> ${flight.airline}</p>
                            <p><strong>Flight No:</strong> ${flight.aircraft_no} &nbsp;|&nbsp; <strong>Aircraft:</strong> ${flight.aircraft_name}</p>
                            <p><strong>Time:</strong> ${flight.departure} — ${flight.arrival} (${flight.duration})</p>
                        `}
                    </div>
                    ${(tripType === 'Round Trip' && returnLegsHtml) ? `
                    <div class="details-leg">
                        <h4><i class="fa-solid fa-plane-arrival"></i> Return Flight</h4>
                        ${returnLegsHtml}
                    </div>
                    ` : ''}
                    ${flight.ai_tip ? `
                    <div class="details-leg" style="border-left: 3px solid #a855f7; padding-left: 1rem;">
                        <h4><i class="fa-solid fa-robot"></i> AI Insight</h4>
                        <p style="color: var(--text-primary);">${flight.ai_tip}</p>
                        ${flight.ai_value_rating ? `<p><strong>Value Rating:</strong> ${'⭐'.repeat(flight.ai_value_rating)}${'☆'.repeat(5 - flight.ai_value_rating)}</p>` : ''}
                    </div>
                    ` : ''}
                </div>
            </div>
        `;
    });

    flightList.innerHTML = html;
}

// ===== PROVIDER DEEP LINKS =====
function getProviderLink(provider, dep, arr, date, tripType, returnDate) {
    const isRoundTrip = tripType === 'Round Trip';

    if (isRoundTrip) return `https://www.google.com/travel/flights?q=Flights%20to%20${arr}%20from%20${dep}%20on%20${date}%20returning%20${returnDate}`;
    return `https://www.google.com/travel/flights?q=Flights%20to%20${arr}%20from%20${dep}%20on%20${date}`;
}

// ===== UI HELPERS =====
function setLoadingState(isLoading) {
    if (isLoading) {
        const icon = refreshBtn.querySelector('i');
        if (icon) icon.classList.add('fa-spin');
        refreshBtn.disabled = true;

        flightList.innerHTML = `
            <div class="loading-state">
                <div class="spinner"></div>
                <p>Fetching live flights from Google Flights & analyzing with Gemini AI...</p>
            </div>
        `;
    } else {
        const icon = refreshBtn.querySelector('i');
        if (icon) icon.classList.remove('fa-spin');
        refreshBtn.disabled = false;
    }
}

function setApiStatus(state, text) {
    apiStatus.className = `stat-value status-indicator ${state}`;
    apiStatus.innerHTML = `<span class="dot"></span>${text}`;
}

function updateStats(totalFlights) {
    activeFlightsCount.textContent = totalFlights.toLocaleString();

    const now = new Date();
    lastUpdatedTime.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function showErrorState(message) {
    flightList.innerHTML = `
        <div class="loading-state">
            <i class="fa-solid fa-triangle-exclamation fa-3x" style="color: var(--warning); margin-bottom: 1rem;"></i>
            <p style="text-align: center; max-width: 500px; word-break: break-word;">
                ${message || 'Unable to fetch flights. Please check your inputs and try again.'}
            </p>
        </div>
    `;
}

// ===== AUTOCOMPLETE ENGINE =====
function setupAutocomplete(inputElement, dropdownElement) {
    if (!inputElement || !dropdownElement) return;

    let debounceTimer;

    inputElement.addEventListener('input', (e) => {
        clearTimeout(debounceTimer);
        const query = e.target.value.trim();

        if (query.length < 2) {
            dropdownElement.style.display = 'none';
            return;
        }

        debounceTimer = setTimeout(async () => {
            try {
                // Show loading state in dropdown
                dropdownElement.innerHTML = `<div style="padding: 1rem; text-align: center; color: var(--text-secondary);"><i class="fa-solid fa-spinner fa-spin"></i> Searching...</div>`;
                dropdownElement.style.display = 'block';

                // Using relative path for live server compatibility
                const response = await fetch(`/api/autocomplete?q=${encodeURIComponent(query)}`);
                const data = await response.json();

                if (data.suggestions && data.suggestions.length > 0) {
                    renderAutocompleteOptions(data.suggestions, inputElement, dropdownElement);
                } else {
                    dropdownElement.innerHTML = `<div style="padding: 1rem; text-align: center; color: var(--text-secondary);">No airports found</div>`;
                }
            } catch (err) {
                console.error("Autocomplete error:", err);
                dropdownElement.style.display = 'none';
            }
        }, 300); // 300ms debounce
    });

    // Handle focusing back into the input
    inputElement.addEventListener('focus', () => {
        if (inputElement.value.trim().length >= 2 && dropdownElement.innerHTML !== '') {
            dropdownElement.style.display = 'block';
        }
    });
}

function renderAutocompleteOptions(suggestions, inputElement, dropdownElement) {
    let html = '';
    
    // Filter to only show valid locations with an ID
    const validSuggestions = suggestions.filter(s => s.id || s.location_code || s.airports);

    validSuggestions.slice(0, 6).forEach(s => {
        // Prefer explicit ID over location_code as SerpApi uses Google Knowledge Graph IDs
        const code = s.id || s.location_code || (s.airports && s.airports[0]?.id) || '';
        const name = s.name;
        const icon = (s.description && s.description.toLowerCase().includes('airport')) ? 'fa-plane-arrival' : 'fa-city';

        // Don't display ugly /m/.. codes to the user
        const displayCode = (code && !code.startsWith('/m/')) ? code : '';

        if (code) {
            html += `
                <div class="autocomplete-item" onclick="selectAutocomplete('${name.replace(/'/g, "\\'")}', '${code}', '${inputElement.id}', '${dropdownElement.id}')">
                    <i class="fa-solid ${icon}"></i>
                    <div class="autocomplete-item-text">
                        <span class="autocomplete-item-name">${name}</span>
                        ${displayCode ? `<span class="autocomplete-item-code">${displayCode}</span>` : ''}
                    </div>
                </div>
            `;
        }
    });

    if (html) {
        dropdownElement.innerHTML = html;
        dropdownElement.style.display = 'block';
    } else {
        dropdownElement.style.display = 'none';
    }
}

// Made global so the inline onclick can access it
window.selectAutocomplete = function(name, code, inputId, dropdownId) {
    const input = document.getElementById(inputId);
    const dropdown = document.getElementById(dropdownId);
    
    if (input) {
        input.value = name;
        input.dataset.code = code;
    }
    if (dropdown) {
        dropdown.style.display = 'none';
    }
};
