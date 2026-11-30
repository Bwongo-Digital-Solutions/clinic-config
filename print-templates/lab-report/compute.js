module.exports = {
  compute: async function ({ context, resolved, data, ValidationError, fhirPath }) {
    if (!context?.patientUUID) {
      throw new ValidationError('patientUUID is required');
    }

    const patient = fhirPath(
      resolved?.patient,
      "Bundle.entry.resource.where(resourceType = 'Patient').first()"
    );

    if (!patient) {
      throw new ValidationError('Patient record was not found');
    }

    const reports = toArray(
      fhirPath(resolved?.reports, "Bundle.entry.resource")
    );

    const observations = toArray(
      fhirPath(resolved?.observations, "Bundle.entry.resource")
    );

    const requests = toArray(
      fhirPath(resolved?.serviceRequests, "Bundle.entry.resource")
    );

    const observationMap = new Map(observations.map(o => [o.id, o]));
    const requestMap = new Map(requests.map(r => [r.id, r]));

    const selectedReports = data?.reportId
      ? reports.filter(r => r.id === data.reportId)
      : reports;

    const finalReports = selectedReports
      .filter(r => fhirPath(r, 'status') === 'final')
      .map(report => {
        const resultRefs = toArray(
          fhirPath(report, 'result.reference')
        );

        const resultObservations = resultRefs
          .map(ref => observationMap.get(refId(ref)))
          .filter(o => o && fhirPath(o, 'status') === 'final');

        const results = resultObservations
          .map(o => buildResult(fhirPath, o));

        if (!results.length) return null;

        const requestRefs = toArray(
          fhirPath(report, 'basedOn.reference')
        );

        const linkedRequests = requestRefs
          .map(ref => requestMap.get(refId(ref)))
          .filter(Boolean);

        const testNames = [
          fhirPath(report, 'code.text'),
          fhirPath(report, 'code.coding.first().display'),
          ...linkedRequests.map(r =>
            fhirPath(r, 'code.text') ??
            fhirPath(r, 'code.coding.first().display')
          )
        ].filter(Boolean);

        const requesterResource = linkedRequests
          .map(r => fhirPath(r, 'requester.reference'))
          .find(Boolean) || '';

        const requesterName = linkedRequests
          .map(r => fhirPath(r, 'requester.display'))
          .find(Boolean) || '';

        const isExternalOrganization =
          /(^|\/)Organization\//i.test(requesterResource);

        const requestedBy = isExternalOrganization
          ? ''
          : requesterName;

        const referringFacility = isExternalOrganization
          ? requesterName
          : '';

        const requestSource = isExternalOrganization
          ? 'External referral'
          : requesterName
            ? 'Provider request — facility not specified'
            : 'Not recorded';

        const testDate =
          fhirPath(report, 'effectiveDateTime') ||
          resultObservations
            .map(o => fhirPath(o, 'effectiveDateTime'))
            .find(Boolean) ||
          '';

        return {
          name: testNames[0] || 'Laboratory Report',
          testDate: formatDate(testDate, context.timeZone),
          issued: formatDate(
            fhirPath(report, 'issued'),
            context.timeZone
          ),
          requestedBy,
          requestSource,
          referringFacility,
          generatedBy: data?.generatedBy || '',
          results
        };
      })
      .filter(Boolean);

    return {
      patientName:
        fhirPath(patient, 'name.first().text') || '',
      patientId:
        fhirPath(patient, "identifier.where(use = 'official').first().value") || '',
      birthDate: fhirPath(patient, 'birthDate') || '',
      gender: fhirPath(patient, 'gender') || '',
      reports: finalReports
    };
  }
};

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function refId(reference) {
  if (!reference) return '';
  return String(reference).split('/').filter(Boolean).pop();
}

function formatDate(value, timeZone) {
  if (!value) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Africa/Kampala',
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    }).format(new Date(value));
  } catch {
    return String(value);
  }
}

function buildResult(fhirPath, observation) {
  const quantity = fhirPath(observation, 'valueQuantity');
  const coded = fhirPath(observation, 'valueCodeableConcept');

  let value = '';

  if (quantity) {
    const number = fhirPath(quantity, 'value');
    const unit = fhirPath(quantity, 'unit');
    value = number == null ? '' : String(number);
    if (unit) value += ` ${unit}`;
  } else {
    value =
      fhirPath(observation, 'valueString') ??
      fhirPath(observation, 'valueInteger') ??
      fhirPath(observation, 'valueBoolean') ??
      fhirPath(coded, 'text') ??
      fhirPath(coded, 'coding.first().display') ??
      '';
  }

  const low = fhirPath(observation, 'referenceRange.first().low.value');
  const high = fhirPath(observation, 'referenceRange.first().high.value');
  const lowUnit = fhirPath(observation, 'referenceRange.first().low.unit');
  const highUnit = fhirPath(observation, 'referenceRange.first().high.unit');
  const rangeText = fhirPath(observation, 'referenceRange.first().text');

  let referenceRange = rangeText || '';
  if (!referenceRange && low != null && high != null) {
    referenceRange = `${low}${lowUnit ? ' ' + lowUnit : ''} – ${high}${highUnit ? ' ' + highUnit : ''}`;
  }

  return {
    name:
      fhirPath(observation, 'code.text') ??
      fhirPath(observation, 'code.coding.first().display') ??
      'Test result',
    value: String(value),
    referenceRange,
    interpretation:
      fhirPath(observation, 'interpretation.first().coding.first().display') ??
      fhirPath(observation, 'interpretation.first().text') ??
      ''
  };
}
