param(
  [string]$ConfigPath = "config/veille-immo.json",
  [string]$OutputDir = "reports",
  [int]$PagesPerLocation = 2,
  [int]$RequestDelayMs = 300,
  [ValidateSet("", "maison", "terrain")]
  [string]$PropertyType = "",
  [int]$MaxPrice = 0,
  [switch]$SkipMobileIndex
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Off

function Resolve-FromWorkspace {
  param([string]$Path)

  if ([System.IO.Path]::IsPathRooted($Path)) {
    return $Path
  }

  return Join-Path (Get-Location) $Path
}

function ConvertTo-Slug {
  param([string]$Value)

  $normalized = $Value.ToLowerInvariant().Normalize([Text.NormalizationForm]::FormD)
  $withoutMarks = -join ($normalized.ToCharArray() | Where-Object {
      [Globalization.CharUnicodeInfo]::GetUnicodeCategory($_) -ne [Globalization.UnicodeCategory]::NonSpacingMark
    })
  return (($withoutMarks -replace '[^a-z0-9]+', '+').Trim('+'))
}

function ConvertFrom-PriceText {
  param([string]$Value)

  if ([string]::IsNullOrWhiteSpace($Value)) {
    return $null
  }

  $digits = ($Value -replace '[^\d]', '')
  if ([string]::IsNullOrWhiteSpace($digits)) {
    return $null
  }

  return [int]$digits
}

function Get-FirstRegexGroup {
  param(
    [string]$Text,
    [string]$Pattern
  )

  $match = [regex]::Match($Text, $Pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
  if ($match.Success -and $match.Groups.Count -gt 1) {
    return $match.Groups[1].Value.Trim()
  }

  return $null
}

function Get-JsonObjectAfterMarker {
  param(
    [string]$Text,
    [string]$Marker
  )

  $markerIndex = $Text.IndexOf($Marker)
  if ($markerIndex -lt 0) {
    return $null
  }

  $jsonStart = $Text.IndexOf("{", $markerIndex)
  if ($jsonStart -lt 0) {
    return $null
  }

  $depth = 0
  $inString = $false
  $escape = $false

  for ($i = $jsonStart; $i -lt $Text.Length; $i++) {
    $ch = $Text[$i]

    if ($inString) {
      if ($escape) {
        $escape = $false
      }
      elseif ($ch -eq "\") {
        $escape = $true
      }
      elseif ($ch -eq '"') {
        $inString = $false
      }
    }
    else {
      if ($ch -eq '"') {
        $inString = $true
      }
      elseif ($ch -eq "{") {
        $depth++
      }
      elseif ($ch -eq "}") {
        $depth--
        if ($depth -eq 0) {
          $json = $Text.Substring($jsonStart, $i - $jsonStart + 1)
          return $json | ConvertFrom-Json
        }
      }
    }
  }

  return $null
}

function Get-ObjectPropertyValue {
  param(
    [object]$Object,
    [string]$Name
  )

  if ($null -eq $Object) {
    return $null
  }

  $property = $Object.PSObject.Properties[$Name]
  if ($property) {
    return $property.Value
  }

  return $null
}

function Join-NonEmpty {
  param([object[]]$Values)

  return (($Values | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_) }) -join " ")
}

function Format-Phone {
  param([string]$Phone)

  if ([string]::IsNullOrWhiteSpace($Phone)) {
    return $null
  }

  return $Phone.Trim()
}

function Invoke-Page {
  param([string]$Url)

  $headers = @{
    "User-Agent" = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    "Accept-Language" = "fr-BE,fr;q=0.9,nl-BE;q=0.8,nl;q=0.7,en;q=0.6"
  }

  return Invoke-WebRequest -Uri $Url -Headers $headers -UseBasicParsing -TimeoutSec 30
}

function Get-PropertySearchProfile {
  param([object]$Config)

  $isTerrain = ([string]$Config.propertyType).ToLowerInvariant() -eq "terrain"
  if ($isTerrain) {
    return [pscustomobject]@{
      IsTerrain = $true
      LabelSingular = "terrain a batir"
      LabelPlural = "terrains a batir"
      ImmowebSearchType = "terrain"
      ImmowebDetailPattern = "terrain(?:-a-batir)?"
      ZimmoType = "terrain"
      ImmovlanType = "terrain"
      SecondHandType = "terrains-terrains-a-batir"
    }
  }

  return [pscustomobject]@{
    IsTerrain = $false
    LabelSingular = "maison"
    LabelPlural = "maisons"
    ImmowebSearchType = "maison"
    ImmowebDetailPattern = "maison"
    ZimmoType = "maison"
    ImmovlanType = "maison"
    SecondHandType = "maisons-a-vendre"
  }
}

function Get-ImmowebSearchUrl {
  param(
    [object]$Config,
    [object]$Location,
    [int]$MaxPrice,
    [int]$Page
  )

  $profile = Get-PropertySearchProfile -Config $Config
  return "https://www.immoweb.be/fr/recherche/$($profile.ImmowebSearchType)/a-vendre/$($Location.immowebSlug)/$($Location.postalCode)?countries=BE&maxPrice=$MaxPrice&orderBy=newest&page=$Page"
}

function Get-PortalLinks {
  param(
    [object]$Config,
    [object]$Location
  )

  $maxPrice = [int]$Config.maxPrice
  $profile = Get-PropertySearchProfile -Config $Config
  $zimmoSlug = $Location.zimmoSlug
  $immovlanSlug = $Location.immovlanSlug
  $encodedLocalAgencyQuery = [uri]::EscapeDataString("$($profile.LabelSingular) a vendre $($Location.name) $maxPrice agence immobiliere")

  return [pscustomobject]@{
    Location = $Location.name
    Immoweb = Get-ImmowebSearchUrl -Config $Config -Location $Location -MaxPrice $maxPrice -Page 1
    Zimmo = "https://www.zimmo.be/fr/$zimmoSlug-$($Location.postalCode)/a-vendre/$($profile.ZimmoType)/?priceIncludeUnknown=0&priceMax=$maxPrice"
    Immovlan = "https://immovlan.be/fr/immobilier/$($profile.ImmovlanType)/a-vendre/${immovlanSlug}?maxprice=$maxPrice"
    LocalAgencies = "https://www.bing.com/search?q=$encodedLocalAgencyQuery"
  }
}

function Read-ImmowebListing {
  param(
    [string]$Url,
    [object]$Location,
    [int]$MaxPrice
  )

  try {
    $profile = Get-PropertySearchProfile -Config $config

    $response = Invoke-Page -Url $Url
    $html = $response.Content
    $titleRaw = Get-FirstRegexGroup -Text $html -Pattern '<title>(.*?)</title>'
    $title = [System.Net.WebUtility]::HtmlDecode($titleRaw)
    $classified = Get-JsonObjectAfterMarker -Text $html -Marker "window.classified = "
    $customer = if ($classified -and $classified.customers) { @($classified.customers)[0] } else { $null }

    if ($config.excludeMonthlySupplement -ne $false -and $title -match '\+\s*\d[\d\s\.\u00A0\u202F]*\s*(?:EUR|\u20ac)\s*/\s*mois') {
      return $null
    }

    if ($config.excludeNotarialSales -ne $false) {
      $isPublicSale = $classified -and $classified.flags -and ($classified.flags.isPublicSale -or $classified.flags.isAnInteractiveSale)
      $isNotaryCustomer = $customer -and $customer.type -and $customer.type -match '(?i)NOTARY|NOTAIRE|NOTARIS'
      $isNotaryText = (($title, $customer.name, $customer.email) -join " ") -match '(?i)\bnotaire\b|\bnotaires\b|\bnotaris\b|\bnotarissen\b|\bnotary\b'

      if ($isPublicSale -or $isNotaryCustomer -or $isNotaryText) {
        return $null
      }
    }

    $priceJson = if ($classified -and $classified.price) { $classified.price.mainValue } else { $null }
    if (-not $priceJson) {
      $priceJson = Get-FirstRegexGroup -Text $html -Pattern '"price"\s*:\s*\{[^}]*"mainValue"\s*:\s*(\d+)'
    }
    $priceFromTitle = Get-FirstRegexGroup -Text $title -Pattern '(\d[\d\s\.\u00A0\u202F]*)(?:\s*)(?:EUR|\u20ac)'
    $price = if ($priceJson) { [int]$priceJson } else { ConvertFrom-PriceText -Value $priceFromTitle }

    if ($null -eq $price -or $price -gt $MaxPrice) {
      return $null
    }

    $property = if ($classified) { $classified.property } else { $null }
    $propertyLocation = if ($property) { $property.location } else { $null }

    if ($profile.IsTerrain) {
      $propertySubtype = Get-ObjectPropertyValue -Object $property -Name "subtype"
      $propertyIdentity = Join-NonEmpty @($title, $Url, $propertySubtype)
      if ($propertyIdentity -notmatch '(?i)terrain-a-batir|terrain\s+[àa]\s+b[aâ]tir|bouwgrond|bouwperceel|building[_ -]?land') {
        return $null
      }
    }

    $bedrooms = if ($profile.IsTerrain) { $null } elseif ($property -and $property.bedroomCount) { $property.bedroomCount } else { Get-FirstRegexGroup -Text $title -Pattern '-\s*(\d+)\s*chambre' }
    $land = if ($profile.IsTerrain -and $property) { Get-ObjectPropertyValue -Object $property -Name "land" } else { $null }
    $surface = if ($land -and (Get-ObjectPropertyValue -Object $land -Name "surface")) { Get-ObjectPropertyValue -Object $land -Name "surface" } elseif ($property -and $property.netHabitableSurface) { $property.netHabitableSurface } else { Get-FirstRegexGroup -Text $title -Pattern '-\s*(\d+)\s*m.' }
    $locality = if ($propertyLocation -and $propertyLocation.locality) { $propertyLocation.locality } else { Get-FirstRegexGroup -Text $title -Pattern '(?:Maison|Terrain(?:\s+[àa]\s+b[aâ]tir)?)\s+[àa]\s+vendre\s+[àa]\s+(.+?)\s+-' }
    if (-not $locality) {
      $locality = $Location.name
    }

    $street = if ($propertyLocation) { $propertyLocation.street } else { $null }
    $number = if ($propertyLocation) { $propertyLocation.number } else { $null }
    $postalCode = if ($propertyLocation) { $propertyLocation.postalCode } else { $Location.postalCode }
    $address = Join-NonEmpty @($street, $number, $postalCode, $locality)

    $latitude = if ($propertyLocation -and $propertyLocation.latitude) { [double]$propertyLocation.latitude } else { [double]$Location.latitude }
    $longitude = if ($propertyLocation -and $propertyLocation.longitude) { [double]$propertyLocation.longitude } else { [double]$Location.longitude }
    $geoPrecision = if ($propertyLocation -and $propertyLocation.latitude -and $propertyLocation.longitude -and $street) { "adresse publiee" } elseif ($propertyLocation -and $propertyLocation.latitude -and $propertyLocation.longitude) { "coordonnees publiees" } else { "centre commune" }

    $pictures = @()
    if ($classified -and $classified.media -and $classified.media.pictures) {
      $pictures = @($classified.media.pictures | ForEach-Object {
          if ($_.largeUrl) { $_.largeUrl }
          elseif ($_.mediumUrl) { $_.mediumUrl }
          elseif ($_.smallUrl) { $_.smallUrl }
        } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
    }

    if ($pictures.Count -eq 0) {
      $ogImage = Get-FirstRegexGroup -Text $html -Pattern '<meta\s+property="og:image"\s+content="([^"]+)"'
      if ($ogImage) {
        $pictures = @([System.Net.WebUtility]::HtmlDecode($ogImage))
      }
    }

    $agentName = if ($customer) { $customer.name } else { $null }
    $agentPhone = if ($customer) { Format-Phone $customer.phoneNumber } else { $null }
    $agentMobile = if ($customer) { Format-Phone $customer.mobileNumber } else { $null }
    $agentEmail = if ($customer) { $customer.email } else { $null }
    $agentWebsite = if ($customer) { $customer.website } else { $null }
    $id = Get-FirstRegexGroup -Text $Url -Pattern '/(\d{6,})(?:\?.*)?$'
    $statusText = Join-NonEmpty @($title, $classified.status, $classified.transactionStatus, $classified.saleStatus)
    $statusFlag = $classified -and $classified.flags -and ($classified.flags.isUnderOption -or $classified.flags.isOption -or $classified.flags.isReserved)
    $statusPattern = '(?i)sous[-\s]?option|onder\s+optie|under\s+option|sale\s+agreed|r(?:e|é)serv(?:e|é|ee|ée)|compromis'
    $isUnderOption = [bool]($statusFlag -or $statusText -match $statusPattern)
    $publication = if ($classified) { Get-ObjectPropertyValue -Object $classified -Name "publication" } else { $null }
    $publicationDate = if ($publication) { Get-ObjectPropertyValue -Object $publication -Name "creationDate" } else { $null }
    $publicationDateSource = if ($publicationDate) { "Immoweb classified.publication.creationDate" } else { $null }

    return [pscustomobject]@{
      Source = "Immoweb"
      Id = $id
      PropertyType = [string]$config.propertyType
      RequestedLocation = $Location.name
      Locality = $locality
      PostalCode = $postalCode
      Address = $address
      Latitude = $latitude
      Longitude = $longitude
      GeoPrecision = $geoPrecision
      Price = $price
      Bedrooms = $bedrooms
      SurfaceM2 = $surface
      AgentName = $agentName
      AgentPhone = $agentPhone
      AgentMobile = $agentMobile
      AgentEmail = $agentEmail
      AgentWebsite = $agentWebsite
      IsUnderOption = $isUnderOption
      UnderOption = $isUnderOption
      SaleStatus = if ($isUnderOption) { "sous option" } else { "" }
      PublicationDate = $publicationDate
      PublicationDateSource = $publicationDateSource
      PhotoCount = $pictures.Count
      PhotoUrls = ($pictures -join " | ")
      Title = $title
      Url = $Url
    }
  }
  catch {
    Write-Warning "Impossible de lire l'annonce Immoweb $Url : $($_.Exception.Message)"
    return $null
  }
}

function Get-ImmowebListings {
  param(
    [object]$Config,
    [object]$Location,
    [int]$PagesPerLocation,
    [int]$RequestDelayMs
  )

  $urls = New-Object System.Collections.Generic.List[string]
  $profile = Get-PropertySearchProfile -Config $Config

  for ($page = 1; $page -le $PagesPerLocation; $page++) {
    $searchUrl = Get-ImmowebSearchUrl -Config $Config -Location $Location -MaxPrice ([int]$Config.maxPrice) -Page $page
    try {
      $response = Invoke-Page -Url $searchUrl
      $pattern = '(?:https:\/\/www\.immoweb\.be)?\/fr\/annonce\/' + $profile.ImmowebDetailPattern + '\/a-vendre\/[^"<> \\]+'
      $matches = [regex]::Matches($response.Content, $pattern, [Text.RegularExpressions.RegexOptions]::IgnoreCase)
      foreach ($match in $matches) {
        $cleanUrl = [System.Net.WebUtility]::HtmlDecode($match.Value)
        if ($cleanUrl.StartsWith("/")) {
          $cleanUrl = "https://www.immoweb.be$cleanUrl"
        }
        if (-not $urls.Contains($cleanUrl)) {
          $urls.Add($cleanUrl)
        }
      }
    }
    catch {
      Write-Warning "Impossible de lire la recherche Immoweb $searchUrl : $($_.Exception.Message)"
    }

    Start-Sleep -Milliseconds $RequestDelayMs
  }

  $results = New-Object System.Collections.Generic.List[object]
  $locationPattern = if ($profile.IsTerrain) {
    "/a-vendre/[^/]+/$([regex]::Escape([string]$Location.postalCode))/"
  } else {
    [regex]::Escape("/a-vendre/$($Location.immowebSlug)/")
  }
  foreach ($url in $urls) {
    if ($Config.strictExactLocation -ne $false -and $url -notmatch $locationPattern) { continue }
    $listing = Read-ImmowebListing -Url $url -Location $Location -MaxPrice ([int]$Config.maxPrice)
    if ($listing) {
      $results.Add($listing)
    }

    Start-Sleep -Milliseconds $RequestDelayMs
  }

  return $results
}

function Get-OpenStreetMapAgencies {
  param([object]$Config)

  if ($Config.includeOpenStreetMapAgencies -eq $false -or -not $Config.agencySearchBbox) {
    return @()
  }

  $bbox = $Config.agencySearchBbox
  $query = @"
[out:json][timeout:25];
(
  node["office"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
  way["office"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
  relation["office"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
  node["shop"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
  way["shop"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
  relation["shop"="estate_agent"]($($bbox.south),$($bbox.west),$($bbox.north),$($bbox.east));
);
out tags center 250;
"@

  $body = "data=" + [uri]::EscapeDataString($query)
  $endpoints = @(
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter"
  )
  $lastError = $null

  foreach ($endpoint in $endpoints) {
    try {
      $response = Invoke-WebRequest `
        -Uri $endpoint `
        -Method Post `
        -Headers @{ Accept = "application/json"; "User-Agent" = "Codex real-estate watch" } `
        -ContentType "application/x-www-form-urlencoded; charset=UTF-8" `
        -Body $body `
        -UseBasicParsing `
        -TimeoutSec 60

      $json = $response.Content | ConvertFrom-Json
      $agencies = New-Object System.Collections.Generic.List[object]

      foreach ($element in @($json.elements)) {
        $tags = $element.tags
        $name = Get-ObjectPropertyValue -Object $tags -Name "name"
        if ([string]::IsNullOrWhiteSpace($name)) {
          continue
        }

        $lat = if ($element.lat) { $element.lat } elseif ($element.center) { $element.center.lat } else { $null }
        $lon = if ($element.lon) { $element.lon } elseif ($element.center) { $element.center.lon } else { $null }
        if (-not $lat -or -not $lon) {
          continue
        }

        $phone = Get-ObjectPropertyValue -Object $tags -Name "phone"
        if (-not $phone) {
          $phone = Get-ObjectPropertyValue -Object $tags -Name "contact:phone"
        }

        $website = Get-ObjectPropertyValue -Object $tags -Name "website"
        if (-not $website) {
          $website = Get-ObjectPropertyValue -Object $tags -Name "contact:website"
        }

        $email = Get-ObjectPropertyValue -Object $tags -Name "email"
        if (-not $email) {
          $email = Get-ObjectPropertyValue -Object $tags -Name "contact:email"
        }

        $street = Get-ObjectPropertyValue -Object $tags -Name "addr:street"
        $houseNumber = Get-ObjectPropertyValue -Object $tags -Name "addr:housenumber"
        $postcode = Get-ObjectPropertyValue -Object $tags -Name "addr:postcode"
        $city = Get-ObjectPropertyValue -Object $tags -Name "addr:city"
        $address = Join-NonEmpty @($street, $houseNumber, $postcode, $city)

        $dedupeKey = "$name|$lat|$lon"
        if ($agencies | Where-Object { $_.DedupeKey -eq $dedupeKey }) {
          continue
        }

        $agencies.Add([pscustomobject]@{
            DedupeKey = $dedupeKey
            Source = "OpenStreetMap"
            Name = $name
            Address = $address
            Latitude = [double]$lat
            Longitude = [double]$lon
            Phone = Format-Phone $phone
            Email = $email
            Website = $website
            OsmUrl = "https://www.openstreetmap.org/$($element.type)/$($element.id)"
          })
      }

      return @($agencies.ToArray() | Sort-Object Name)
    }
    catch {
      $lastError = $_.Exception.Message
      Write-Warning "Endpoint OpenStreetMap indisponible ($endpoint) : $lastError"
    }
  }

  Write-Warning "Impossible de recuperer les agences locales OpenStreetMap : $lastError"
  return @()
}

function Convert-ExternalLinksToLocalActions {
  param([string]$Html)

  $pattern = '<a\b([^>]*?)\bhref=(["''])(https?://[^"'']+)\2([^>]*)>([\s\S]*?)</a>'
  return [regex]::Replace($Html, $pattern, {
      param($match)

      $url = [System.Net.WebUtility]::HtmlDecode($match.Groups[3].Value)
      $label = $match.Groups[5].Value
      $safeUrl = [System.Net.WebUtility]::HtmlEncode($url)
      return "<button type=""button"" class=""external-link-button"" data-external-url=""$safeUrl"">$label</button>"
    })
}

function ConvertTo-CoordinateDouble {
  param([object]$Value)

  if ($null -eq $Value) {
    return $null
  }
  if ($Value -is [double] -or $Value -is [float] -or $Value -is [decimal]) {
    return [double]$Value
  }

  $text = ([string]$Value).Trim()
  if ([string]::IsNullOrWhiteSpace($text)) {
    return $null
  }

  $normalized = ($text -replace '\s', '')
  if ($normalized -match '^-?\d+,\d+$') {
    $normalized = $normalized -replace ',', '.'
  }

  return [double]::Parse($normalized, [System.Globalization.CultureInfo]::InvariantCulture)
}

function New-HtmlReport {
  param(
    [object]$Config,
    [object[]]$Listings,
    [object[]]$PortalLinks,
    [object[]]$LocalAgencies,
    [datetime]$RunAt
  )

  $profile = Get-PropertySearchProfile -Config $Config
  $propertyHeading = if ($profile.IsTerrain) { "Terrains a batir" } else { "Maisons" }

  $style = @"
body { font-family: Segoe UI, Arial, sans-serif; margin: 0; color: #182026; background: #f6f7f8; }
main { max-width: 1440px; margin: 0 auto; padding: 28px; }
h1 { margin: 0 0 6px; font-size: 28px; }
h2 { margin: 34px 0 12px; font-size: 20px; }
.meta { color: #5c6670; margin-bottom: 20px; }
.note { background: #fff8df; border: 1px solid #eed074; padding: 12px 14px; border-radius: 6px; margin: 16px 0 22px; }
#map { height: 650px; border: 1px solid #d8dee3; border-radius: 6px; background: #e8ecef; margin-bottom: 24px; }
.map-fallback { display: flex; align-items: center; justify-content: center; height: 100%; color: #4d5963; padding: 16px; text-align: center; }
.map-tools { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: -4px 0 10px; color: #4d5963; }
.map-toggle { display: inline-flex; align-items: center; gap: 8px; background: #fff; border: 1px solid #d8dee3; border-radius: 5px; padding: 8px 10px; }
.map-legend { display: inline-flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.legend-dot { display: inline-block; width: 11px; height: 11px; border-radius: 50%; margin-right: 5px; vertical-align: -1px; }
.legend-immoweb { background: #0b5c86; }
.legend-immovlan { background: #e11d48; }
.legend-zimmo { background: #7c3aed; }
.legend-agency-direct { background: #2f6f3e; }
.legend-p2p { background: #d97706; }
.legend-osm { background: #fff; border: 1px solid #5f6b73; }
.source-map-pin { display: block; width: 18px; height: 18px; border-radius: 50% 50% 50% 0; transform: rotate(-45deg); border: 2px solid #fff; box-shadow: 0 2px 7px rgba(0,0,0,.35); }
.source-map-pin::after { content: ""; position: absolute; width: 6px; height: 6px; border-radius: 50%; background: rgba(255,255,255,.88); left: 6px; top: 6px; }
.source-map-pin-immoweb { background: #0b5c86; }
.source-map-pin-immovlan { background: #e11d48; }
.source-map-pin-zimmo { background: #7c3aed; }
.source-map-pin-agency { background: #2f6f3e; }
.source-map-pin-p2p { background: #d97706; }
.map-popup { min-width: 220px; max-width: 290px; }
.map-popup-source { display: inline-flex; border-radius: 999px; padding: 3px 7px; background: #eef3f6; color: #253540; font: 700 11px Arial, sans-serif; text-transform: uppercase; margin-bottom: 6px; }
.map-popup-title { font: 700 14px/1.3 Arial, sans-serif; color: #17202a; margin-bottom: 5px; }
.map-popup-price { font: 700 14px Arial, sans-serif; color: #0b513c; margin-bottom: 6px; }
.map-popup-details, .map-popup-address, .map-popup-contact { font: 12px/1.35 Arial, sans-serif; color: #3d4852; margin-top: 5px; }
.map-popup-actions { margin-top: 8px; }
.map-popup-actions button { border: 0; background: #fff; color: #0b5c86; font: 600 12px Arial, sans-serif; padding: 0; cursor: pointer; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
.listing-card { background: #fff; border: 1px solid #dde2e5; border-radius: 6px; overflow: hidden; }
.listing-body { padding: 14px; }
.listing-title { font-size: 16px; font-weight: 650; line-height: 1.35; margin-bottom: 9px; }
.price { white-space: nowrap; font-weight: 700; color: #0b513c; }
.facts { display: flex; flex-wrap: wrap; gap: 8px 14px; color: #3d4852; margin: 8px 0 10px; }
.fact-label { color: #6a737d; }
.contact { background: #f3f6f7; border-radius: 6px; padding: 10px; margin-top: 10px; line-height: 1.45; }
.photo-strip { display: flex; gap: 8px; overflow-x: auto; overscroll-behavior-x: contain; padding: 10px; background: #111820; scroll-snap-type: x proximity; }
.photo-button { border: 0; padding: 0; background: transparent; cursor: zoom-in; scroll-snap-align: start; flex: 0 0 auto; }
.photo-button:focus-visible { outline: 3px solid #fff; outline-offset: 2px; border-radius: 5px; }
.photo-strip img { height: 168px; width: 224px; object-fit: cover; border-radius: 5px; display: block; background: #26313a; }
.photo-empty { color: #cfd8df; padding: 18px; min-height: 60px; }
.photo-viewer { position: fixed; inset: 0; z-index: 9999; background: rgba(12, 17, 22, 0.92); display: none; align-items: center; justify-content: center; padding: 24px; }
.photo-viewer[aria-hidden="false"] { display: flex; }
.photo-viewer-panel { max-width: min(1120px, 96vw); max-height: 92vh; display: flex; flex-direction: column; gap: 12px; align-items: stretch; }
.photo-viewer-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; color: #fff; }
.photo-viewer-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.photo-viewer-close { border: 1px solid #c8d1d8; background: #fff; color: #121820; border-radius: 5px; padding: 9px 12px; cursor: pointer; font-weight: 650; }
.photo-viewer img { max-width: 96vw; max-height: calc(92vh - 56px); object-fit: contain; border-radius: 6px; background: #1f2932; }
.links { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 10px; }
.external-link-button { border: 0; background: transparent; color: #0b5c86; cursor: pointer; font: inherit; padding: 0; text-align: left; }
.external-link-button:hover, .external-link-button:focus-visible { text-decoration: underline; }
.external-link-viewer { position: fixed; inset: 0; z-index: 10000; background: rgba(12, 17, 22, 0.72); display: none; align-items: center; justify-content: center; padding: 20px; }
.external-link-viewer[aria-hidden="false"] { display: flex; }
.external-link-panel { width: min(620px, 96vw); background: #fff; border-radius: 7px; box-shadow: 0 18px 52px rgba(0, 0, 0, 0.28); padding: 18px; }
.external-link-title { font-weight: 700; margin-bottom: 10px; }
.external-link-url { width: 100%; box-sizing: border-box; min-height: 92px; resize: vertical; border: 1px solid #c9d2d8; border-radius: 5px; padding: 10px; color: #182026; font: 14px/1.35 Consolas, "Courier New", monospace; }
.external-link-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
.external-link-copy, .external-link-close { border: 1px solid #c8d1d8; border-radius: 5px; padding: 9px 12px; cursor: pointer; font-weight: 650; }
.external-link-copy { background: #0b5c86; border-color: #0b5c86; color: #fff; }
.external-link-close { background: #fff; color: #121820; }
.external-link-status { color: #5c6670; font-size: 13px; min-height: 18px; }
table { width: 100%; border-collapse: collapse; background: #fff; margin-top: 12px; }
th, td { border-bottom: 1px solid #e5e8ea; padding: 9px 10px; text-align: left; vertical-align: top; }
th { background: #eef2f4; font-weight: 600; }
a { color: #0b5c86; text-decoration: none; }
a:hover { text-decoration: underline; }
.empty { background: #fff; border: 1px solid #e5e8ea; padding: 16px; border-radius: 6px; }
.small { color: #687480; font-size: 13px; }
@media (max-width: 680px) {
  main { padding: 18px; }
  .cards { grid-template-columns: 1fr; }
  .photo-strip img { width: 190px; height: 142px; }
  .photo-viewer { padding: 14px; }
  .photo-viewer-toolbar { align-items: flex-start; flex-direction: column; }
  .external-link-viewer { align-items: flex-end; padding: 12px; }
  .external-link-panel { width: 100%; }
  #map { height: 360px; }
}
"@

  $listingCards = if ($Listings.Count -gt 0) {
    ($Listings | Sort-Object Price, RequestedLocation | ForEach-Object {
        $title = [System.Net.WebUtility]::HtmlEncode($_.Title)
        $locality = [System.Net.WebUtility]::HtmlEncode($_.Locality)
        $requested = [System.Net.WebUtility]::HtmlEncode($_.RequestedLocation)
        $price = "{0:N0} EUR" -f [int]$_.Price
        $beds = if ($_.Bedrooms) { [System.Net.WebUtility]::HtmlEncode($_.Bedrooms) } else { "" }
        $surface = if ($_.SurfaceM2) { "$([System.Net.WebUtility]::HtmlEncode($_.SurfaceM2)) m2" } else { "" }
        $address = if ($_.Address) { [System.Net.WebUtility]::HtmlEncode($_.Address) } else { "" }
        $geoPrecision = if ($_.GeoPrecision) { [System.Net.WebUtility]::HtmlEncode($_.GeoPrecision) } else { "" }
        $agent = if ($_.AgentName) { [System.Net.WebUtility]::HtmlEncode($_.AgentName) } else { "Contact non publie" }
        $phoneLinks = @()
        if ($_.AgentPhone) {
          $safePhone = [System.Net.WebUtility]::HtmlEncode($_.AgentPhone)
          $phoneLinks += "<a href='tel:$($_.AgentPhone)'>$safePhone</a>"
        }
        if ($_.AgentMobile -and $_.AgentMobile -ne $_.AgentPhone) {
          $safeMobile = [System.Net.WebUtility]::HtmlEncode($_.AgentMobile)
          $phoneLinks += "<a href='tel:$($_.AgentMobile)'>$safeMobile</a>"
        }
        if ($_.AgentEmail) {
          $safeEmail = [System.Net.WebUtility]::HtmlEncode($_.AgentEmail)
          $phoneLinks += "<a href='mailto:$($_.AgentEmail)'>$safeEmail</a>"
        }
        if ($_.AgentWebsite) {
          $safeWebsite = [System.Net.WebUtility]::HtmlEncode($_.AgentWebsite)
          $phoneLinks += "<a href='$($_.AgentWebsite)' target='_blank' rel='noopener noreferrer'>Site agence</a>"
        }
        $contact = if ($phoneLinks.Count -gt 0) { $phoneLinks -join " · " } else { "Numero non publie" }

        $photoUrls = if ($_.PhotoUrls) { @($_.PhotoUrls -split '\s+\|\s+') } else { @() }
        $photos = if ($photoUrls.Count -gt 0) {
          ($photoUrls | ForEach-Object {
              $photoUrl = [System.Net.WebUtility]::HtmlEncode($_)
              "<button type='button' class='photo-button' data-photo-src='$photoUrl' data-photo-title='$title' aria-label='Agrandir la photo'><img loading='lazy' src='$photoUrl' alt='Photo annonce'></button>"
            }) -join "`n"
        }
        else {
          "<div class='photo-empty'>Pas de photo extraite</div>"
        }

        $mapLink = if ($_.Latitude -and $_.Longitude) {
          "<a href='https://www.openstreetmap.org/?mlat=$($_.Latitude)&mlon=$($_.Longitude)#map=17/$($_.Latitude)/$($_.Longitude)' target='_blank' rel='noopener noreferrer'>Voir sur carte</a>"
        }
        else {
          ""
        }

        @"
<article class="listing-card" id="listing-$($_.Id)">
  <div class="photo-strip">$photos</div>
  <div class="listing-body">
    <div class="listing-title">$title</div>
    <div class="facts">
      <div><span class="fact-label">Prix</span> <span class="price">$price</span></div>
      <div><span class="fact-label">Commune</span> $locality</div>
      <div><span class="fact-label">Recherche</span> $requested</div>
      <div><span class="fact-label">Ch.</span> $beds</div>
      <div><span class="fact-label">Surface</span> $surface</div>
    </div>
    <div class="small">$address <span class="fact-label">($geoPrecision)</span></div>
    <div class="contact"><strong>$agent</strong><br>$contact</div>
    <div class="links"><a href="$($_.Url)" target="_blank" rel="noopener noreferrer">Ouvrir l'annonce</a>$mapLink</div>
  </div>
</article>
"@
      }) -join "`n"
  }
  else {
    "<div class='empty'>Aucun $($profile.LabelSingular) Immoweb trouve automatiquement sous $($Config.maxPrice) EUR pour les communes configurees.</div>"
  }

  $detectedAgencyRows = if ($Listings.Count -gt 0) {
    ($Listings | Where-Object { $_.AgentName } | Group-Object AgentName | Sort-Object @{ Expression = "Count"; Descending = $true }, Name | ForEach-Object {
        $first = $_.Group | Select-Object -First 1
        $phones = @($_.Group.AgentPhone + $_.Group.AgentMobile | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique) -join "<br>"
        $emails = @($_.Group.AgentEmail | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique) -join "<br>"
        $websites = @($_.Group.AgentWebsite | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
        $websiteHtml = if ($websites.Count -gt 0) { ($websites | ForEach-Object { "<a href='$_' target='_blank' rel='noopener noreferrer'>Site</a>" }) -join "<br>" } else { "" }
        $locations = @($_.Group.RequestedLocation | Select-Object -Unique) -join ", "
        "<tr><td>$([System.Net.WebUtility]::HtmlEncode($_.Name))</td><td>$($_.Count)</td><td>$([System.Net.WebUtility]::HtmlEncode($locations))</td><td>$([System.Net.WebUtility]::HtmlEncode($phones))</td><td>$([System.Net.WebUtility]::HtmlEncode($emails))</td><td>$websiteHtml</td></tr>"
      }) -join "`n"
  }
  else {
    ""
  }

  $detectedAgencyTable = if ($detectedAgencyRows) {
    @"
<table>
  <thead><tr><th>Agence annonce</th><th>Biens</th><th>Communes</th><th>Telephone</th><th>Email</th><th>Site</th></tr></thead>
  <tbody>$detectedAgencyRows</tbody>
</table>
"@
  }
  else {
    "<div class='empty'>Aucune agence detectee dans les annonces retenues.</div>"
  }

  $localAgencyRows = if ($LocalAgencies.Count -gt 0) {
    ($LocalAgencies | Sort-Object Name | ForEach-Object {
        $name = [System.Net.WebUtility]::HtmlEncode($_.Name)
        $address = [System.Net.WebUtility]::HtmlEncode($_.Address)
        $phone = [System.Net.WebUtility]::HtmlEncode($_.Phone)
        $email = [System.Net.WebUtility]::HtmlEncode($_.Email)
        $website = if ($_.Website) { "<a href='$($_.Website)' target='_blank' rel='noopener noreferrer'>Site</a>" } else { "" }
        "<tr><td>$name</td><td>$address</td><td>$phone</td><td>$email</td><td>$website</td><td><a href='$($_.OsmUrl)' target='_blank' rel='noopener noreferrer'>OSM</a></td></tr>"
      }) -join "`n"
  }
  else {
    ""
  }

  $localAgencyTable = if ($localAgencyRows) {
    @"
<table>
  <thead><tr><th>Agence locale OSM</th><th>Adresse</th><th>Telephone</th><th>Email</th><th>Site</th><th>Carte</th></tr></thead>
  <tbody>$localAgencyRows</tbody>
</table>
"@
  }
  else {
    "<div class='empty'>Aucune agence locale recuperee via OpenStreetMap/Overpass.</div>"
  }

  $portalRows = ($PortalLinks | ForEach-Object {
      $location = [System.Net.WebUtility]::HtmlEncode($_.Location)
      "<tr><td>$location</td><td><a href='$($_.Immoweb)' target='_blank' rel='noopener noreferrer'>Immoweb</a></td><td><a href='$($_.Zimmo)' target='_blank' rel='noopener noreferrer'>Zimmo</a></td><td><a href='$($_.Immovlan)' target='_blank' rel='noopener noreferrer'>Immovlan</a></td><td><a href='$($_.LocalAgencies)' target='_blank' rel='noopener noreferrer'>Agences locales</a></td></tr>"
    }) -join "`n"

  $listingMarkers = @($Listings | Where-Object { $_.Latitude -and $_.Longitude } | ForEach-Object {
      [pscustomobject]@{
        id = $_.Id
        title = $_.Title
        price = [int]$_.Price
        lat = ConvertTo-CoordinateDouble $_.Latitude
        lon = ConvertTo-CoordinateDouble $_.Longitude
        address = $_.Address
        precision = $_.GeoPrecision
        agent = $_.AgentName
        phone = if ($_.AgentMobile) { $_.AgentMobile } else { $_.AgentPhone }
        url = $_.Url
        source = $_.Source
      }
    })
  $agencyMarkers = @($LocalAgencies | Where-Object { $_.Latitude -and $_.Longitude } | ForEach-Object {
      [pscustomobject]@{
        name = $_.Name
        lat = ConvertTo-CoordinateDouble $_.Latitude
        lon = ConvertTo-CoordinateDouble $_.Longitude
        address = $_.Address
        phone = $_.Phone
        url = $_.OsmUrl
      }
    })
  $listingMarkersJson = ConvertTo-Json -InputObject @($listingMarkers) -Depth 4 -Compress
  $agencyMarkersJson = ConvertTo-Json -InputObject @($agencyMarkers) -Depth 4 -Compress

  return @"
<!doctype html>
<html lang="fr">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Veille immobiliere - $($RunAt.ToString("yyyy-MM-dd"))</title>
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
  <style>$style</style>
</head>
<body>
<main>
  <h1>Veille immobiliere quotidienne</h1>
  <div class="meta">$propertyHeading a vendre jusqu'a $($Config.maxPrice) EUR - rapport du $($RunAt.ToString("yyyy-MM-dd HH:mm")) - $($Listings.Count) annonce(s) retenue(s), $($LocalAgencies.Count) agence(s) locale(s) OSM.</div>
  <div class="note">Extraction automatique detaillee: Immoweb. Les coordonnees, contacts et photos proviennent des donnees publiques de l'annonce quand elles sont publiees. Zimmo, Immovlan et certains sites d'agences peuvent bloquer l'extraction automatique; les liens de controle restent inclus.</div>

  <h2>Carte des biens</h2>
  <div class="map-tools">
    <div class="map-legend">
      <span><span class="legend-dot legend-immoweb"></span>Immoweb</span>
      <span><span class="legend-dot legend-immovlan"></span>Immovlan</span>
      <span><span class="legend-dot legend-zimmo"></span>Zimmo</span>
      <span><span class="legend-dot legend-agency-direct"></span>Agence locale</span>
      <span><span class="legend-dot legend-p2p"></span>Particulier</span>
      <span><span class="legend-dot legend-osm"></span>Agences OSM</span>
    </div>
    <label class="map-toggle"><input id="toggleAgencies" type="checkbox"> Afficher les agences locales</label>
  </div>
  <div id="map"><div class="map-fallback">Chargement de la carte...</div></div>

  <h2>Annonces trouvees automatiquement</h2>
  <section class="cards">
  $listingCards
  </section>

  <h2>Agences detectees dans les annonces</h2>
  $detectedAgencyTable

  <h2>Agences locales cartographiees</h2>
  <div class="small">Source: OpenStreetMap/Overpass sur le perimetre configure. Cette liste aide a reperer les agences locales a surveiller, mais ne remplace pas un annuaire officiel.</div>
  $localAgencyTable

  <h2>Liens de controle par commune</h2>
  <table>
    <thead>
      <tr>
        <th>Commune</th>
        <th>Immoweb</th>
        <th>Zimmo</th>
        <th>Immovlan</th>
        <th>Agences locales</th>
      </tr>
    </thead>
    <tbody>
$portalRows
    </tbody>
  </table>
</main>
<div id="photoViewer" class="photo-viewer" aria-hidden="true" role="dialog" aria-modal="true" aria-label="Photo agrandie">
  <div class="photo-viewer-panel">
    <div class="photo-viewer-toolbar">
      <div id="photoViewerTitle" class="photo-viewer-title"></div>
      <button id="photoViewerClose" class="photo-viewer-close" type="button">Retour à la page principale</button>
    </div>
    <img id="photoViewerImage" alt="Photo annonce agrandie">
  </div>
</div>
<div id="externalLinkViewer" class="external-link-viewer" aria-hidden="true" role="dialog" aria-modal="true" aria-label="Lien externe">
  <div class="external-link-panel">
    <div id="externalLinkTitle" class="external-link-title">Lien externe</div>
    <textarea id="externalLinkUrl" class="external-link-url" readonly></textarea>
    <div class="external-link-actions">
      <button id="externalLinkCopy" class="external-link-copy" type="button">Copier le lien</button>
      <button id="externalLinkClose" class="external-link-close" type="button">Fermer</button>
      <span id="externalLinkStatus" class="external-link-status" aria-live="polite"></span>
    </div>
  </div>
</div>
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
<script>
const listingMarkers = $listingMarkersJson;
const agencyMarkers = $agencyMarkersJson;

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, function (char) {
    return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char];
  });
}

function money(value) {
  return new Intl.NumberFormat("fr-BE", { maximumFractionDigits: 0 }).format(value) + " EUR";
}

function staticMapPopupHtml(item) {
  const contact = [item.agent, item.phone].filter(Boolean).map(escapeHtml).join(" · ") || "non publie";
  return [
    "<div class='map-popup'>",
    "<div class='map-popup-source'>" + escapeHtml(item.source || "Source") + "</div>",
    "<div class='map-popup-title'>" + escapeHtml(item.title || "Annonce") + "</div>",
    "<div class='map-popup-price'>" + escapeHtml(money(item.price)) + "</div>",
    "<div class='map-popup-details'><span><strong>Precision</strong> " + escapeHtml(item.precision || "non publiee") + "</span></div>",
    item.address ? "<div class='map-popup-address'>" + escapeHtml(item.address) + "</div>" : "",
    "<div class='map-popup-contact'><strong>Contact</strong> " + contact + "</div>",
    "<div class='map-popup-actions'><button type='button' class='external-link-button' data-external-url='" + escapeHtml(item.url) + "'>Ouvrir l'annonce</button></div>",
    "</div>"
  ].join("");
}

function staticSourceKind(source) {
  const name = String(source || "").toLowerCase();
  if (name.includes("immovlan")) return "immovlan";
  if (name.includes("zimmo")) return "zimmo";
  if (name.includes("agence locale") || name.includes("site direct")) return "agency";
  if (name.includes("2ememain") || name.includes("particulier")) return "p2p";
  return "immoweb";
}

function staticSourceIcon(source) {
  const kind = staticSourceKind(source);
  return L.divIcon({
    className: "source-map-marker",
    html: "<span class='source-map-pin source-map-pin-" + kind + "'></span>",
    iconSize: [18, 18],
    iconAnchor: [9, 18],
    popupAnchor: [0, -18]
  });
}

const externalLinkViewer = document.getElementById("externalLinkViewer");
const externalLinkTitle = document.getElementById("externalLinkTitle");
const externalLinkUrl = document.getElementById("externalLinkUrl");
const externalLinkCopy = document.getElementById("externalLinkCopy");
const externalLinkClose = document.getElementById("externalLinkClose");
const externalLinkStatus = document.getElementById("externalLinkStatus");
let lastExternalButton = null;

function openExternalLinkPanel(button) {
  lastExternalButton = button;
  externalLinkTitle.textContent = button.textContent.trim() || "Lien externe";
  externalLinkUrl.value = button.dataset.externalUrl || "";
  externalLinkStatus.textContent = "";
  externalLinkViewer.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
  externalLinkUrl.focus();
  externalLinkUrl.select();
}

function closeExternalLinkPanel() {
  externalLinkViewer.setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
  if (lastExternalButton) {
    lastExternalButton.focus();
  }
}

document.addEventListener("click", (event) => {
  const button = event.target.closest(".external-link-button");
  if (!button) {
    return;
  }

  event.preventDefault();
  event.stopPropagation();
  openExternalLinkPanel(button);
}, true);

externalLinkCopy.addEventListener("click", async () => {
  const url = externalLinkUrl.value;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(url);
      externalLinkStatus.textContent = "Lien copié";
    } else {
      throw new Error("Clipboard unavailable");
    }
  } catch {
    externalLinkUrl.focus();
    externalLinkUrl.select();
    externalLinkStatus.textContent = "Lien sélectionné";
  }
});

externalLinkClose.addEventListener("click", closeExternalLinkPanel);
externalLinkViewer.addEventListener("click", (event) => {
  if (event.target === externalLinkViewer) {
    closeExternalLinkPanel();
  }
});

const mapElement = document.getElementById("map");
if (window.L && (listingMarkers.length || agencyMarkers.length)) {
  window.listingMarkers = listingMarkers;
  window.agencyMarkers = agencyMarkers;
  mapElement.innerHTML = "";
  const map = L.map("map", { scrollWheelZoom: true, attributionControl: true });
  map.attributionControl.setPrefix("");
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors"
  }).addTo(map);
  window.veilleImmoMap = map;
  window.veilleImmoStaticMapIncludesAllListings = true;

  const listingLayer = L.layerGroup().addTo(map);
  const agencyLayer = L.layerGroup();
  window.veilleImmoListingLayer = listingLayer;
  window.veilleImmoAgencyLayer = agencyLayer;
  const listingBounds = [];
  const allBounds = [];
  listingMarkers.forEach((item) => {
    const marker = L.marker([item.lat, item.lon], { icon: staticSourceIcon(item.source) }).addTo(listingLayer);
    marker.bindPopup(staticMapPopupHtml(item));
    listingBounds.push([item.lat, item.lon]);
    allBounds.push([item.lat, item.lon]);
  });

  agencyMarkers.forEach((item) => {
    L.circleMarker([item.lat, item.lon], {
      radius: 4,
      color: "#5f6b73",
      weight: 1,
      fillColor: "#ffffff",
      fillOpacity: 0.85
    }).addTo(agencyLayer).bindPopup(
      "<strong>" + escapeHtml(item.name) + "</strong><br>" +
      escapeHtml(item.address) + "<br>" +
      escapeHtml(item.phone) + "<br>" +
      "<button type='button' class='external-link-button' data-external-url='" + escapeHtml(item.url) + "'>Voir sur OSM</button>"
    );
    allBounds.push([item.lat, item.lon]);
  });

  const initialBounds = listingBounds.length ? listingBounds : allBounds;
  if (initialBounds.length === 1) {
    map.setView(initialBounds[0], 14);
  } else {
    map.fitBounds(initialBounds, { padding: [26, 26] });
  }

  const agencyToggle = document.getElementById("toggleAgencies");
  agencyToggle.addEventListener("change", () => {
    if (agencyToggle.checked) {
      agencyLayer.addTo(map);
    } else {
      map.removeLayer(agencyLayer);
    }
  });
} else {
  mapElement.innerHTML = "<div class='map-fallback'>Carte indisponible: aucun point ou bibliotheque Leaflet non chargee.</div>";
}

const photoViewer = document.getElementById("photoViewer");
const photoViewerImage = document.getElementById("photoViewerImage");
const photoViewerTitle = document.getElementById("photoViewerTitle");
const photoViewerClose = document.getElementById("photoViewerClose");
let lastPhotoButton = null;

function openPhotoViewer(button) {
  lastPhotoButton = button;
  photoViewerImage.src = button.dataset.photoSrc;
  photoViewerTitle.textContent = button.dataset.photoTitle || "Photo annonce";
  photoViewer.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
  photoViewerClose.focus();
}

function closePhotoViewer() {
  photoViewer.setAttribute("aria-hidden", "true");
  photoViewerImage.removeAttribute("src");
  document.body.style.overflow = "";
  if (lastPhotoButton) {
    lastPhotoButton.focus();
  }
}

document.querySelectorAll(".photo-button").forEach((button) => {
  button.addEventListener("click", () => openPhotoViewer(button));
});

photoViewerClose.addEventListener("click", closePhotoViewer);
photoViewer.addEventListener("click", (event) => {
  if (event.target === photoViewer) {
    closePhotoViewer();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && photoViewer.getAttribute("aria-hidden") === "false") {
    closePhotoViewer();
  }
  if (event.key === "Escape" && externalLinkViewer.getAttribute("aria-hidden") === "false") {
    closeExternalLinkPanel();
  }
});
</script>
</body>
</html>
"@
}

$resolvedConfigPath = Resolve-FromWorkspace -Path $ConfigPath
$resolvedOutputDir = Resolve-FromWorkspace -Path $OutputDir
$config = Get-Content -Raw -LiteralPath $resolvedConfigPath | ConvertFrom-Json
if (-not [string]::IsNullOrWhiteSpace($PropertyType)) {
  $config.propertyType = $PropertyType
}
if ($MaxPrice -gt 0) {
  $config.maxPrice = $MaxPrice
}

New-Item -ItemType Directory -Path $resolvedOutputDir -Force | Out-Null

$runAt = Get-Date
$dateStamp = $runAt.ToString("yyyy-MM-dd")
$progressScript = Join-Path $PSScriptRoot 'collection-progress.mjs'
if ($env:GITHUB_ACTIONS -eq 'true') { & node $progressScript $config.propertyType OSM 0 1 }
$allListings = New-Object System.Collections.Generic.List[object]
$portalLinks = New-Object System.Collections.Generic.List[object]
$agenciesCsvPath = Join-Path $resolvedOutputDir "agences-locales-$dateStamp.csv"
$todayAgenciesCsv = if ((Test-Path -LiteralPath $agenciesCsvPath) -and ((Get-Item -LiteralPath $agenciesCsvPath).Length -gt 500)) {
  Get-Item -LiteralPath $agenciesCsvPath
}
$previousAgenciesCsv = Get-ChildItem -LiteralPath $resolvedOutputDir -Filter "agences-locales-*.csv" -ErrorAction SilentlyContinue |
  Where-Object { $_.Length -gt 500 } |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1

if ($todayAgenciesCsv) {
  Write-Host "Agences locales: cache du jour"
  $localAgencies = Import-Csv -LiteralPath $todayAgenciesCsv.FullName
}
else {
  Write-Host "Recherche agences locales OpenStreetMap"
  $localAgencies = Get-OpenStreetMapAgencies -Config $config
}
if (@($localAgencies).Count -eq 0 -and $previousAgenciesCsv) {
  Write-Warning "Utilisation du dernier CSV agences non vide: $($previousAgenciesCsv.FullName)"
  $localAgencies = Import-Csv -LiteralPath $previousAgenciesCsv.FullName
}

$locationsDone = 0
if ($env:GITHUB_ACTIONS -eq 'true') { & node $progressScript $config.propertyType Immoweb 0 $config.locations.Count }
foreach ($location in $config.locations) {
  Write-Host "Recherche Immoweb: $($location.name)"
  $portalLinks.Add((Get-PortalLinks -Config $config -Location $location))
  $listings = Get-ImmowebListings -Config $config -Location $location -PagesPerLocation $PagesPerLocation -RequestDelayMs $RequestDelayMs
  foreach ($listing in $listings) {
    if (-not ($allListings | Where-Object { $_.Source -eq $listing.Source -and $_.Id -eq $listing.Id })) {
      $allListings.Add($listing)
    }
  }
  $locationsDone++
  if ($env:GITHUB_ACTIONS -eq 'true') { & node $progressScript $config.propertyType Immoweb $locationsDone $config.locations.Count }
}

$csvPath = Join-Path $resolvedOutputDir "veille-immo-$dateStamp.csv"
$htmlPath = Join-Path $resolvedOutputDir "veille-immo-$dateStamp.html"
$latestPath = Join-Path $resolvedOutputDir "latest.html"
$indexPath = Join-Path $resolvedOutputDir "index.html"

$listingsArray = @($allListings.ToArray())
$portalLinksArray = @($portalLinks.ToArray())
$localAgenciesArray = @($localAgencies)

$listingsArray | Sort-Object Price, RequestedLocation | Export-Csv -Path $csvPath -NoTypeInformation -Encoding UTF8
if ($localAgenciesArray.Count -gt 0 -or -not (Test-Path -LiteralPath $agenciesCsvPath)) {
  $localAgenciesArray |
    Select-Object Source, Name, Address, Latitude, Longitude, Phone, Email, Website, OsmUrl |
    Export-Csv -Path $agenciesCsvPath -NoTypeInformation -Encoding UTF8
}
else {
  Write-Warning "CSV agences locales conserve car la collecte OpenStreetMap est vide: $agenciesCsvPath"
}
$html = New-HtmlReport -Config $config -Listings $listingsArray -PortalLinks $portalLinksArray -LocalAgencies $localAgenciesArray -RunAt $runAt
$html = Convert-ExternalLinksToLocalActions -Html $html
Set-Content -LiteralPath $htmlPath -Value $html -Encoding UTF8
Set-Content -LiteralPath $latestPath -Value $html -Encoding UTF8
Set-Content -LiteralPath $indexPath -Value $html -Encoding UTF8
$mobileIndexPath = Join-Path (Split-Path -Parent $PSScriptRoot) "mobile-index.html"
if (-not $SkipMobileIndex) {
  Set-Content -LiteralPath $mobileIndexPath -Value $html -Encoding UTF8
}

Write-Host ""
Write-Host "Rapport HTML: $htmlPath"
Write-Host "Index HTML: $indexPath"
if (-not $SkipMobileIndex) {
  Write-Host "Index mobile: $mobileIndexPath"
}
Write-Host "CSV: $csvPath"
Write-Host "CSV agences locales: $agenciesCsvPath"
Write-Host "Type de bien: $($config.propertyType)"
Write-Host "Prix maximum: $($config.maxPrice) EUR"
Write-Host "Annonces Immoweb retenues: $($allListings.Count)"
Write-Host "Agences locales OSM: $($localAgenciesArray.Count)"
